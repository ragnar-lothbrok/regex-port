/**
 * Reads java.util.regex patterns. The rules follow Java 21; where older versions
 * differ, a note says so. They were checked against the engine, see test/.
 */
import { type Fold, type Node, type Prop, type SetItem, children, seq, some, walk } from './ast.ts';
import { canBacktrack, captures, len } from './analyse.ts';
import { type Range, closeOver, firstDifference, normalise, propRegex, variants } from './charset.ts';
import { Parser, type State } from './parser.ts';

const range = (lo: number, hi = lo): SetItem => ({ t: 'range', lo, hi });
const list = (...ranges: Range[]): SetItem => ({ t: 'ranges', ranges, neg: false });
const prop = (kind: Prop['kind'], value: string): SetItem => ({ t: 'prop', prop: { kind, value }, neg: false });
const gc = (value: string) => prop('gc', value);
const bin = (value: string) => prop('bin', value);

/** What Java takes for the end of a line, apart from \r\n. */
const LINE_ENDS = [range(10), range(13), range(0x85), range(0x2028, 0x2029)];
const LETTERS = list([0x41, 0x5a], [0x61, 0x7a]);

type Class = { items: SetItem[]; neg?: boolean };

/** \p{Alpha} and friends, which mean ASCII unless UNICODE_CHARACTER_CLASS is set. */
const POSIX: Record<string, Class> = {
  Lower: { items: [list([0x61, 0x7a])] }, Upper: { items: [list([0x41, 0x5a])] }, ASCII: { items: [list([0, 0x7f])] }, Alpha: { items: [LETTERS] },
  Digit: { items: [list([0x30, 0x39])] }, Alnum: { items: [list([0x30, 0x39], [0x41, 0x5a], [0x61, 0x7a])] },
  Punct: { items: [list([0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e])] }, Graph: { items: [list([0x21, 0x7e])] }, Print: { items: [list([0x20, 0x7e])] },
  Blank: { items: [list([9, 9], [0x20, 0x20])] }, Cntrl: { items: [list([0, 0x1f], [0x7f, 0x7f])] }, XDigit: { items: [list([0x30, 0x39], [0x41, 0x46], [0x61, 0x66])] },
  Space: { items: [list([9, 13], [0x20, 0x20])] },
};

/** Properties written \p{IsName}, in upper case, and the meaning of the POSIX names with UNICODE_CHARACTER_CLASS. */
const WORD: Class = { items: [bin('Alphabetic'), gc('M'), gc('Nd'), gc('Pc'), bin('Join_Control')] };
const UNICODE: Record<string, Class> = {
  ALPHABETIC: { items: [bin('Alphabetic')] }, LETTER: { items: [gc('L')] }, IDEOGRAPHIC: { items: [bin('Ideographic')] }, LOWERCASE: { items: [bin('Lowercase')] },
  UPPERCASE: { items: [bin('Uppercase')] }, TITLECASE: { items: [gc('Lt')] }, WHITE_SPACE: { items: [bin('White_Space')] }, CONTROL: { items: [gc('Cc')] },
  PUNCTUATION: { items: [gc('P')] }, HEX_DIGIT: { items: [gc('Nd'), bin('Hex_Digit')] }, ASSIGNED: { items: [gc('Cn')], neg: true },
  NONCHARACTER_CODE_POINT: { items: [bin('Noncharacter_Code_Point')] }, DIGIT: { items: [gc('Nd')] }, ALNUM: { items: [bin('Alphabetic'), gc('Nd')] },
  BLANK: { items: [gc('Zs'), list([9, 9])] }, GRAPH: { items: [bin('White_Space'), gc('Cc'), gc('Cs'), gc('Cn')], neg: true },
  PRINT: { items: [gc('Zl'), gc('Zp'), gc('Cc'), gc('Cs'), gc('Cn')], neg: true }, WORD, JOIN_CONTROL: { items: [bin('Join_Control')] },
  EMOJI: { items: [bin('Emoji')] }, EMOJI_PRESENTATION: { items: [bin('Emoji_Presentation')] }, EMOJI_MODIFIER: { items: [bin('Emoji_Modifier')] },
  EMOJI_MODIFIER_BASE: { items: [bin('Emoji_Modifier_Base')] }, EMOJI_COMPONENT: { items: [bin('Emoji_Component')] }, EXTENDED_PICTOGRAPHIC: { items: [bin('Extended_Pictographic')] },
};
const ALIAS: Record<string, string> = { WHITESPACE: 'WHITE_SPACE', HEXDIGIT: 'HEX_DIGIT', NONCHARACTERCODEPOINT: 'NONCHARACTER_CODE_POINT', JOINCONTROL: 'JOIN_CONTROL' };
const POSIX_UNICODE: Record<string, string> = {
  ALPHA: 'ALPHABETIC', LOWER: 'LOWERCASE', UPPER: 'UPPERCASE', SPACE: 'WHITE_SPACE', PUNCT: 'PUNCTUATION', XDIGIT: 'HEX_DIGIT', ALNUM: 'ALNUM', CNTRL: 'CONTROL', DIGIT: 'DIGIT', BLANK: 'BLANK', GRAPH: 'GRAPH', PRINT: 'PRINT',
};

/** The methods of java.lang.Character that have a name here. */
const METHODS: Record<string, Class> = {
  javaLowerCase: { items: [bin('Lowercase')] }, javaUpperCase: { items: [bin('Uppercase')] }, javaAlphabetic: { items: [bin('Alphabetic')] }, javaIdeographic: { items: [bin('Ideographic')] },
  javaTitleCase: { items: [gc('Lt')] }, javaDigit: { items: [gc('Nd')] }, javaDefined: { items: [gc('Cn')], neg: true }, javaLetter: { items: [gc('L')] }, javaLetterOrDigit: { items: [gc('L'), gc('Nd')] },
  javaSpaceChar: { items: [gc('Z')] }, javaISOControl: { items: [list([0, 0x1f], [0x7f, 0x9f])] },
  javaWhitespace: { items: [list([9, 13], [0x1c, 0x20], [0x1680, 0x1680], [0x2000, 0x2006], [0x2008, 0x200a], [0x2028, 0x2029], [0x205f, 0x205f], [0x3000, 0x3000])] },
};
const CATEGORIES = new Set('Cn Lu Ll Lt Lm Lo Mn Me Mc Nd Nl No Zs Zl Zp Cc Cf Co Cs Pd Ps Pe Pc Po Sm Sc Sk So Pi Pf L M N Z C P S LC'.split(' '));
/** Names whose meaning depends on upper and lower case. */
const CASED = /^(Lu|Ll|Lt|LC|Lower|Upper|(Is)?(lowercase|uppercase|titlecase|Lu|Ll|Lt|LC)|java(Lower|Upper|Title)Case)$/i;

export class JavaParser extends Parser {
  /** References to groups that have not finished, which match only what an earlier pass of a loop left there. */
  early: { node: Node; start: number }[] = [];

  override scanGroups(): void {} // \11 looks only at the groups opened so far

  override get fold(): Fold | null { return !this.st.i ? null : this.st.u ? 'java' : 'ascii'; }

  override parse() {
    const parsed = super.parse();
    walk(parsed.node, (n) => {
      if (n.t === 'quant' && n.max > 1)
        for (const e of this.early) if (some(n.body, (x) => x === e.node)) this.cannot('forward-reference', 'This refers to a group that has not finished yet. In a loop Java uses the text from an earlier pass; the other engines cannot do that.', e.start);
    });
    const note = parsed.notes.find((n) => n.code === 'java-line-ends');
    if (note) [note.index, note.spans] = [this.lineEndsAt[0]!, this.lineEndsAt.map((at) => [at, this.ends.get(at) ?? at + 1])];
    for (const n of parsed.notes) if (n.index !== undefined) n.spans ??= [[n.index, this.ends.get(n.index) ?? Math.min(n.index + 1, this.src.length)]];
    parsed.lastAstral = Math.max(-1, ...[...this.src.matchAll(/[\ud800-\udbff][\udc00-\udfff]/g)].map((m) => m.index));
    return parsed;
  }

  override checkLookbehinds(root: Node): void {
    walk(root, (n) => {
      if (n.t !== 'look' || n.ahead) return;
      if (some(n.body, (x) => x.t === 'backref')) this.fail('Java does not allow a backreference inside a lookbehind', n.at);
      if (some(n.body, (x) => (x.t === 'quant' && x.max === Infinity) || x.t === 'grapheme'))
        this.cannot('lookbehind-width', 'Java asks for a lookbehind with a maximum length. It lets a few open-ended ones through, but what those match is not defined.', n.at!);
    });
  }

  override skipLayout(): void {
    for (;;) {
      const c = this.peek();
      if (c !== undefined && /[\t\n\v\f\r ]/.test(c)) this.pos++;
      else if (c === '#') while (this.peek() !== undefined && !(this.st.d ? /\n/ : /[\n\r\u0085\u2028\u2029]/).test(this.peek()!)) this.pos++;
      else return;
      this.droppedLayout = true;
    }
  }

  override skipNothing(): void {
    for (;;) {
      const before = this.pos;
      if (this.st.x) this.skipLayout();
      while (this.eat('\\Q\\E'));
      if (this.pos === before) return;
    }
  }

  // --- repeats ---

  override quantifier(): { min: number; max: number } | null {
    if (this.peek() !== '{') return super.quantifier();
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.pos));
    if (!m) this.fail('Java needs \\{ for a brace that is not part of a repeat such as {2,3}');
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] ? Number(m[3]) : Infinity;
    if (max < min || min > 0x7fffffff || (max !== Infinity && max > 0x7fffffff)) this.fail('Illegal repetition range');
    this.pos += m[0].length;
    return { min, max };
  }

  /** The long s-s letter: Java finds its capital form only when it stands next to another plain letter in the pattern. */
  override sequence(): Node {
    const node = super.sequence();
    const items = node.t === 'seq' ? node.items : [node];
    const plain = (n: Node | undefined) => n?.t === 'char' && n.i === 'java' && !this.finished.has(n);
    // A flag setting such as (?d) between two letters keeps them apart as well.
    const touching = (a: Node, b: Node) => !a.span || !b.span || !/\(\?[a-zA-Z-]*\)/.test(this.src.slice(a.span[1], b.span[0]).replace(/#.*/g, ''));
    items.forEach((n, k) => {
      if (this.finished.has(n)) return; // from a (?:...) in this sequence, which Java keeps apart
      if (n.t === 'quant' && n.body.t === 'char') n.body = this.sharpS(n.body);
      else if (!(plain(items[k - 1]) && touching(items[k - 1]!, n)) && !(plain(items[k + 1]) && touching(n, items[k + 1]!))) items[k] = this.sharpS(n);
    });
    items.forEach((n) => this.finished.add(n));
    return node.t === 'seq' ? node : items[0]!;
  }
  finished = new WeakSet<Node>();
  sharpS(n: Node): Node { return n.t === 'char' && n.cp === 0xdf ? { ...n, i: null } : n; }

  override quantified(node: Node): Node {
    if (this.quoting) return node;
    this.skipNothing();
    const q = this.quantifier();
    if (!q) return node;
    this.skipNothing();
    const kind = this.eat('?') ? 'lazy' : this.eat('+') ? 'possessive' : 'greedy';
    this.skipNothing();
    if (/[*+?]/.test(this.peek() ?? '')) this.fail(`Dangling "${this.peek()}"`);
    // Repeating something that matches no characters and sets no group changes nothing.
    if (len(node).max === 0 && captures(node).length === 0) return q.min === 0 ? { t: 'empty' } : node;
    // Each pass of a possessive loop runs on its own and Java never goes back into it. The same goes for \R in any loop.
    if ((kind === 'possessive' && canBacktrack(node)) || this.isBreak(node)) node = { t: 'atomic', body: node };
    // Nor into the \R of a group that it repeats in its quicker way, which it does when the group leaves nothing else to choose.
    else if ((q.min !== 0 || q.max !== 1) && !this.chooses(node))
      walk(node, (n) => {
        if (!this.isBreak(n)) return;
        const { items } = n as Extract<Node, { t: 'alt' }>;
        Object.assign(n, { t: 'atomic', body: { t: 'alt', items: [...items] } });
      });
    return { t: 'quant', ...q, kind, body: node };
  }
  /** The two branches of each \R that was read. */
  breaks = new WeakSet<Node[]>();
  isBreak(n: Node): boolean { return n.t === 'alt' && this.breaks.has(n.items); }
  chooses(n: Node): boolean { return !this.isBreak(n) && (n.t === 'alt' || n.t === 'cond' || (n.t === 'quant' && n.min !== n.max) || children(n).some((x) => this.chooses(x))); }

  // --- atoms ---

  /** "$", "^" and "." with Java's own list of line ends, written with lookarounds so that every target can say it. */
  lineEnds(index: number): void {
    if (this.lineEndsAt.push(index) > 1) return;
    this.notes.push({ kind: 'safe', code: 'java-line-ends', message: 'In Java ".", "^" and "$" treat \\n, \\r\\n, \\r, U+0085, U+2028 and U+2029 as line ends. That list was written out. If your text has only \\n line ends, adding the d flag to the Java pattern first gives a shorter result.' });
  }
  lineEndsAt: number[] = [];
  behindIs(items: SetItem[], neg: boolean, other = false): Node { return { t: 'look', ahead: false, neg, body: items.length === 1 && items[0]!.t === 'range' && !other ? { t: 'char', cp: items[0]!.lo, i: null } : { t: 'set', neg: other, items, i: null } }; }
  aheadIs(body: Node, neg = false): Node { return { t: 'look', ahead: true, neg, body }; }

  override atom(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.peek()!;
    const out = (node: Node) => ({ node, repeatable: true });
    const any: Node = { t: 'dot', excl: 'none' };
    if (this.quoting) return super.atom();
    switch (c) {
      case '^':
        this.pos++;
        if (!this.st.m) return out({ t: 'assert', k: 'bos' });
        // Never at the end of the text, not even when the text is empty.
        if (this.st.d) return out(seq([{ t: 'assert', k: 'bolLf' }, this.aheadIs(any)]));
        this.lineEnds(start);
        return out(seq([this.behindIs(LINE_ENDS, true, true), this.notInside(), this.aheadIs(any)]));
      case '$':
        this.pos++;
        return out(this.st.m ? this.lineEnd(start) : this.textEnd(start));
      case '.':
        this.pos++;
        if (this.st.s) return out(any);
        if (this.st.d) return out({ t: 'dot', excl: 'lf' });
        this.lineEnds(start);
        return out({ t: 'set', neg: true, items: LINE_ENDS, i: null, dot: true });
      case '*':
      case '+':
      case '?':
        return this.fail(`Dangling "${c}"`);
      case '{':
        this.quantifier(); // or it fails
        this.skipNothing();
        if (!this.eat('?')) this.eat('+');
        if (/[*+?]/.test(this.peek() ?? '')) this.fail(`Dangling "${this.peek()}"`);
        this.notes.push({ kind: 'safe', code: 'stacked-repeat', message: 'A count that does not directly follow something to repeat, such as the second one in a{2}{3}, has no effect in Java, so it was dropped. If both counts should apply, put a group around the first part: (?:a{2}){3}.', index: start });
        return null;
    }
    return super.atom();
  }

  /** Not between \r and \n. */
  notInside(): Node { return { t: 'look', ahead: true, neg: true, body: seq([this.behindIs([range(13)], false), { t: 'char', cp: 10, i: null }]) }; }

  lineEnd(start: number): Node {
    if (this.st.d) return { t: 'assert', k: 'eolLf' };
    this.lineEnds(start);
    return seq([this.aheadIs({ t: 'set', neg: true, items: LINE_ENDS, i: null }, true), this.notInside()]);
  }

  /** "$" without MULTILINE, and \Z: the end, or before a final line end. */
  textEnd(start: number): Node {
    if (this.st.d) return { t: 'assert', k: 'eosnl' };
    this.lineEnds(start);
    const char = (cp: number): Node => ({ t: 'char', cp, i: null });
    const ends: Node = { t: 'alt', items: [seq([char(13), char(10)]), seq([this.behindIs([range(13)], true), char(10)]), { t: 'set', neg: false, items: LINE_ENDS.slice(1), i: null }] };
    return this.aheadIs(seq([{ t: 'quant', min: 0, max: 1, kind: 'greedy', body: ends }, { t: 'assert', k: 'eos' }]));
  }

  override name(end: string): string {
    const at = this.pos;
    const raw = this.until(end, 'group name');
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(raw)) this.fail(`Bad group name "${raw}": Java allows only ASCII letters and digits`, at);
    return raw;
  }

  override capture(name: string | null, start: number): Node {
    if (name !== null && this.names.has(name)) this.fail(`The group name "${name}" is already used`, start);
    return super.capture(name, start);
  }

  override group(start: number): { node: Node; repeatable: boolean } | null {
    const done = (node: Node) => ({ node, repeatable: true });
    if (this.st.x) this.skipLayout();
    if (!this.eat('?')) return done(this.capture(null, start));
    if (this.eat(':')) return done(this.inner());
    if (this.eat('>')) return done({ t: 'atomic', body: this.inner() });
    for (const [text, ahead, neg] of [['=', true, false], ['!', true, true], ['<=', false, false], ['<!', false, true]] as const)
      if (this.eat(text)) return done({ t: 'look', ahead, neg, body: ahead ? this.innerLook() : this.innerBehind(), at: start });
    if (this.eat('<')) return done(this.capture(this.name('>'), start));
    const node = this.scopedFlags(start);
    return node ? done(node) : null;
  }

  override scopedFlags(start: number): Node | null {
    const m = /^([a-zA-Z]*)(?:-([a-zA-Z]*))?([:)])/.exec(this.src.slice(this.pos));
    if (!m) this.fail('Unknown group syntax (?', start);
    const st: State = { ...this.st };
    const set = (letters: string, v: boolean) => {
      for (const f of letters) {
        if (f === 'U') st.uc = st.u = v; // UNICODE_CHARACTER_CLASS brings UNICODE_CASE with it
        else if ('imsxud'.includes(f)) st[f as 'i'] = v;
        else this.fail(`Unknown inline flag "${f}"`, start);
      }
    };
    set(m[1]!, true);
    set(m[2] ?? '', false);
    this.pos += m[0].length;
    const saved = this.st;
    this.st = st;
    if (m[3] === ')') return null; // lasts until the enclosing group ends
    const body = this.inner();
    this.st = saved;
    return body;
  }

  override ref(n: number, start: number): Node {
    if (this.closed.has(n)) return { t: 'backref', n, i: this.fold };
    const node: Node = { t: 'never' };
    this.early.push({ node, start });
    this.notes.push({ kind: 'safe', code: 'forward-reference', index: start, message: `\\${n} points at a group that has not matched yet${n > this.groupCount ? ' or does not exist' : ''}. In Java that never matches, so it was written as something that always fails.` });
    return node;
  }

  override escape(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.src[this.pos + 1];
    if (c === undefined) this.fail('Pattern ends with a backslash');
    const two = (node: Node) => {
      this.pos += 2;
      return { node, repeatable: true };
    };
    switch (c) {
      case 'A': return two({ t: 'assert', k: 'bos' });
      case 'z': return two({ t: 'assert', k: 'eos' });
      case 'Z': return two(this.textEnd(start));
      case 'G': {
        const node: Node = { t: 'assert', k: 'search' };
        this.gSeen.push(node);
        return two(node);
      }
      case 'Q':
        this.pos += 2;
        this.quoting = true;
        return null;
      case 'E': return this.fail('\\E without \\Q', start);
      case 'B':
      case 'b':
        if (this.src.startsWith('{g}', this.pos + 2)) {
          this.pos += 3;
          return two(this.cannot('grapheme-boundary', '\\b{g} asks for the border between two user-visible characters. Only Java has it.', start));
        }
        return two(this.st.uc ? this.boundary(c === 'B') : { t: 'wordb', neg: c === 'B', mode: 'java' });
      case 'R': {
        const items: Node[] = [seq([{ t: 'char', cp: 13, i: null }, { t: 'char', cp: 10, i: null }]), { t: 'set', neg: false, i: null, items: [range(10, 13), range(0x85), range(0x2028, 0x2029)] }];
        this.breaks.add(items);
        return two({ t: 'alt', items });
      }
      case 'X': return two({ t: 'grapheme' });
      case 'k':
        if (this.src[this.pos + 2] !== '<') this.fail('\\k must be followed by a name in <>', start);
        this.pos += 3;
        {
          const name = this.name('>');
          const n = this.names.get(name);
          if (n === undefined) this.fail(`Java needs the group "${name}" to come before the reference to it`, start);
          return { node: this.ref(n, start), repeatable: true };
        }
    }
    if (/[1-9]/.test(c)) {
      let n = Number(c);
      this.pos += 2;
      while (/\d/.test(this.peek() ?? '') && n * 10 + Number(this.peek()) <= this.groupCount) n = n * 10 + Number(this.src[this.pos++]);
      return { node: this.ref(n, start), repeatable: true };
    }
    const cls = this.shortClass();
    if (cls) return { node: cls, repeatable: true };
    const cp = this.charEscape();
    return { node: this.charNode(cp, start), repeatable: true };
  }

  override literal(cp: number): { node: Node; repeatable: boolean } { return { node: this.charNode(cp, this.pos - String.fromCodePoint(cp).length), repeatable: true }; }
  charNode(cp: number, _at: number): Node { return { t: 'char', cp, i: this.fold }; }

  /** With UNICODE_CHARACTER_CLASS, \b is exactly the border of \w. */
  boundary(neg: boolean): Node {
    const word = (ahead: boolean, no: boolean): Node => ({ t: 'look', ahead, neg: no, body: { t: 'set', neg: false, items: WORD.items, i: null } });
    return { t: 'alt', items: [seq([word(false, false), word(true, !neg)]), seq([word(false, true), word(true, neg)])] };
  }

  override charEscape(): number {
    const start = this.pos;
    const c = this.src[this.pos + 1]!;
    const simple: Record<string, number> = { t: 9, n: 10, r: 13, f: 12, a: 7, e: 27 };
    const take = (re: RegExp, what: string): string => {
      const m = re.exec(this.src.slice(start));
      if (!m) return this.fail(`Bad ${what} escape`, start);
      this.pos = start + m[0].length;
      return m[1]!;
    };
    if (c in simple) {
      this.pos += 2;
      return simple[c]!;
    }
    if (c === '0') return parseInt(take(/^\\0([0-3][0-7]{2}|[0-7]{1,2})/, 'octal'), 8);
    if (c === 'x' && this.src[start + 2] === '{') return this.codePoint(parseInt(take(/^\\x\{([0-9a-fA-F]{1,8})\}/, '\\x{}'), 16), start);
    if (c === 'x') return parseInt(take(/^\\x([0-9a-fA-F]{2})/, '\\x'), 16);
    if (c === 'u') {
      const hi = parseInt(take(/^\\u([0-9a-fA-F]{4})/, '\\u'), 16);
      const low = hi >= 0xd800 && hi <= 0xdbff ? /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.src.slice(this.pos)) : null;
      if (!low) return this.codePoint(hi, start);
      this.pos += 6;
      return (hi - 0xd800) * 0x400 + (parseInt(low[1]!, 16) - 0xdc00) + 0x10000;
    }
    if (c === 'c') {
      this.pos += 2;
      if (this.peek() === undefined) this.fail('\\c must be followed by a character', start);
      return this.takeChar() ^ 64; // Java does not turn the letter into upper case first
    }
    if (c === 'N') {
      const name = take(/^\\N\{([^}]*)\}/, '\\N{}');
      this.cannot('named-character', `Look up the code point of "${name}" and write it as \\uXXXX. This tool does not carry the Unicode name table.`, start);
      return 0;
    }
    if (/[a-zA-Z0-9]/.test(c)) this.fail(`Unknown escape \\${c}`, start);
    this.pos++;
    return this.wholeChar(this.takeChar(), start);
  }

  // --- classes ---

  refused(code: string, message: string, index: number): Node {
    this.cannot(code, message, index);
    return { t: 'never' };
  }

  one(c: Class, neg = false): Node { return { t: 'set', neg: neg !== (c.neg ?? false), items: c.items, i: null }; }

  /** \d, \w, \h, \p{...} and so on as a node, or null when the escape is something else. */
  shortClass(): Node | null {
    const start = this.pos;
    const c = this.src[this.pos + 1]!;
    const lower = c.toLowerCase();
    const neg = c !== lower;
    if ('dwshv'.includes(lower)) {
      this.pos += 2;
      if (this.st.uc && lower === 'w') return this.one(WORD, neg);
      if (this.st.uc && lower === 's') return this.one(UNICODE.WHITE_SPACE!, neg);
      return { t: 'set', neg: false, i: null, items: [{ t: 'esc', k: lower as 'd', mode: 'hv'.includes(lower) || this.st.uc ? 'uni' : 'ascii', neg }] };
    }
    if (lower !== 'p') return null;
    this.pos += 2;
    const name = this.eat('{') ? this.until('}', '\\p{') : this.peek() === undefined ? this.fail('Malformed \\p', start) : String.fromCodePoint(this.takeChar());
    if (this.st.i && CASED.test(name)) {
      if (!this.st.uc && /^(Lower|Upper)$/.test(name)) {
        this.notes.push({ kind: 'safe', code: 'java-cased-class', message: `When case is ignored, \\p{${name}} matches both cases in current Java (seen in 21) but not in older versions (seen in 11). The current meaning was used.`, index: start });
        return this.one({ items: [LETTERS] }, neg);
      }
      return this.refused('cased-property', `\\p{${name}} together with the i flag has different rules in each engine. Remove the i flag or use \\p{L}.`, start);
    }
    const known = this.property(name);
    if (known === undefined) this.fail(`Java has no property named {${name}}`, start);
    return known ? this.one(known, neg) : this.refused('property', `\\p{${name}} is not a property this tool knows how to translate.`, start);
  }

  /** Null: Java has it, but it cannot be translated. Undefined: Java does not have it. */
  property(name: string): Class | null | undefined {
    const category = (v: string): Class | undefined => (CATEGORIES.has(v) ? { items: [gc(v)] } : undefined);
    const script = (v: string): Class | undefined => {
      const title = v.toLowerCase().replace(/(^|_)([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
      return /^\w+$/.test(v) && propRegex({ kind: 'sc', value: title }) ? { items: [prop('sc', title)] } : undefined;
    };
    const plain = (v: string): Class | null | undefined => {
      if (this.st.uc && POSIX_UNICODE[v.toUpperCase()]) return UNICODE[POSIX_UNICODE[v.toUpperCase()]!];
      if (v === 'LD') return { items: [gc('L'), gc('Nd')] };
      if (v === 'L1') return { items: [list([0, 0xff])] };
      if (v === 'all') return { items: [list([0, 0x10ffff])] };
      return category(v) ?? POSIX[v] ?? METHODS[v] ?? (/^java(IdentifierIgnorable|JavaIdentifierStart|JavaIdentifierPart|UnicodeIdentifierStart|UnicodeIdentifierPart|Mirrored)$/.test(v) ? null : undefined);
    };
    const eq = name.indexOf('=');
    if (eq >= 0) {
      const [key, value] = [name.slice(0, eq).toLowerCase(), name.slice(eq + 1)];
      if (key === 'sc' || key === 'script') return script(value);
      if (key === 'blk' || key === 'block') return null;
      return key === 'gc' || key === 'general_category' ? plain(value) : undefined;
    }
    if (name.startsWith('In')) return null; // Unicode blocks: no other engine here has them
    if (name.startsWith('Is')) {
      const rest = name.slice(2);
      const upper = rest.toUpperCase();
      return UNICODE[ALIAS[upper] ?? upper] ?? plain(rest) ?? script(rest);
    }
    return plain(name);
  }

  override charClass(start: number): Node {
    const before = this.classSyntax;
    this.classSyntax = false;
    const node = this.classBody(start);
    if (this.classSyntax) this.notes.push({ kind: 'safe', code: 'set-operations', message: 'Java allows classes inside classes and && for what two of them have in common. The class was worked out and written in plain form.', index: start });
    this.classSyntax = before;
    return node;
  }
  classSyntax = false;

  classBody(start: number): Node {
    const neg = this.eat('^');
    const parts: Node[] = [];
    let here: Node | null = null;
    let quoting = false;
    let bracketsOnly = true;
    const skip = () => {
      for (;;) {
        const at = this.pos;
        if (quoting ? this.eat('\\E') : this.eat('\\Q')) quoting = !quoting;
        if (!quoting && this.st.x) this.skipLayout();
        if (this.pos === at) return;
      }
    };
    const add = (n: Node) => void (here = here === null ? n : this.union(here, n));
    const single = (): number => {
      const at = this.pos;
      if (quoting || this.peek() !== '\\') return this.wholeChar(this.takeChar(), at);
      if (this.eat('\\v')) return 11;
      return this.charEscape();
    };
    for (;;) {
      skip();
      const at = this.pos;
      const c = this.peek();
      if (c === undefined) this.fail('Unterminated character class', start);
      if (!quoting && c === ']' && (here !== null || parts.length > 0)) {
        this.pos++;
        break;
      }
      if (!quoting && this.at('&&')) {
        this.classSyntax = true;
        this.pos += 2;
        skip();
        const end = !quoting && (this.peek() === ']' || this.peek() === '&');
        if (here === null || end) {
          this.cannot('class-operand', 'One side of && is empty here. Java versions do not agree on what that means, so write the class without it.', at);
          here ??= { t: 'never' };
          if (this.peek() === ']') continue;
        }
        parts.push(here);
        here = null;
        bracketsOnly = true;
        continue;
      }
      if (!quoting && c === '[') {
        this.classSyntax = true;
        this.pos++;
        add(this.classBody(at));
        continue;
      }
      if (parts.length && here !== null && bracketsOnly) this.oldIntersection(at);
      bracketsOnly = false;
      // Next to a dash, \v is the one character U+000B, as it was before Java 8.
      const short = quoting || c !== '\\' || this.at('\\v-') ? null : this.shortClass();
      if (short) {
        add(short);
        continue;
      }
      const lo = single();
      skip();
      const next = this.src[this.pos + 1];
      if (quoting || this.peek() !== '-' || next === undefined || next === ']' || next === '[') {
        add(this.chars(lo, lo));
        continue;
      }
      this.pos++;
      skip();
      const hiAt = this.pos;
      if (!quoting && this.peek() === '\\' && /[dDwWsShHVpPbBRXGAZzk1-9]/.test(this.src[this.pos + 1] ?? '')) this.fail('Illegal character range', hiAt);
      const hi = single();
      if (hi < lo) this.fail('Range out of order in character class', at);
      add(this.chars(lo, hi));
    }
    const all = here === null ? parts : [...parts, here];
    const value = all.reduce((a, b) => this.both(a, b));
    return neg ? this.invert(value) : value;
  }

  /** [a-c&&[^b]d]: Java 11 takes only "d" as the right side. */
  oldIntersection(index: number): void {
    this.notes.push({ kind: 'safe', code: 'java-intersection', message: 'After && this class has an inner class followed by more characters. Current Java (seen in 21) takes them together, older versions (seen in 11) only the last piece. The current meaning was used.', index });
  }

  chars(lo: number, hi: number): Node {
    const i = this.fold;
    if (i === 'java' && lo === hi && lo === 0xdf) return { t: 'set', neg: false, i, items: [list([lo, lo])] };
    if (i !== 'java' || lo === hi) return { t: 'set', neg: false, items: [range(lo, hi)], i };
    // A range is tested with the upper case of a character and with the lower case of that, which is not the same in both directions.
    const closed = closeOver([[lo, hi]], 'java');
    const real = normalise(closed.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, k) => a + k)).filter((c) => (c >= lo && c <= hi) || javaTries(c).some((d) => d >= lo && d <= hi)).map((c): Range => [c, c]));
    return { t: 'set', neg: false, i, items: [firstDifference(closed, real) === null ? range(lo, hi) : { t: 'ranges', ranges: real, neg: false }] };
  }

  /** The list is complete as it stands: folding it again could add to it. */
  override fromList(ranges: Range[]): Node {
    const n = super.fromList(ranges);
    return n.t === 'set' && this.fold ? { ...n, i: null, items: [{ t: 'ranges', neg: false, ranges: n.items.map((x): Range => (x.t === 'range' ? [x.lo, x.hi] : [0, 0])) }] } : n;
  }
}

/** The upper case of a character, and the lower case of that. */
const javaTries = (c: number): number[] => {
  const up = [...String.fromCodePoint(c).toUpperCase()];
  const upper = up.length === 1 ? up[0]!.codePointAt(0)! : c;
  return [upper, ...variants(c, 'java').filter((d) => [...String.fromCodePoint(upper).toLowerCase()][0] === String.fromCodePoint(d))];
};
