/** Reads patterns of Python's third-party regex module. */
import { type Fold, type Node, type Parsed, type Prop, type SetItem, children, seq, some, walk } from './ast.ts';
import { captures, groupBodies, textKind } from './analyse.ts';
import { MAX_CP, type Range, casedCodePoints, closeOver, complement, inRanges, itemMatches, normalise, variants } from './charset.ts';
import { Parser, type State } from './parser.ts';
import { parsePcreProp } from './props.ts';

const range = (lo: number, hi = lo): SetItem => ({ t: 'range', lo, hi });
const list = (...ranges: Range[]): SetItem => ({ t: 'ranges', ranges, neg: false });
const bin = (value: string): SetItem => ({ t: 'prop', prop: { kind: 'bin', value }, neg: false });
const gc = (value: string): SetItem => ({ t: 'prop', prop: { kind: 'gc', value }, neg: false });

type Class = { items: SetItem[]; neg?: boolean };
const ALNUM: Class = { items: [bin('Alphabetic'), gc('Nd')] };
const WORD: Class = { items: [{ t: 'esc', k: 'w', mode: 'pyregex', neg: false }] };
const BLANK: Class = { items: [gc('Zs'), range(9)] };
const GRAPH: Class = { items: [bin('White_Space'), gc('Cc'), gc('Cs'), gc('Cn')], neg: true };
const PRINT: Class = { items: [gc('Zl'), gc('Zp'), gc('Cc'), gc('Cs'), gc('Cn')], neg: true };
/** Names that are not Unicode properties, in upper case. */
const NAMED: Record<string, Class> = {
  ALNUM, WORD, BLANK, GRAPH, PRINT, ALPHA: { items: [bin('Alphabetic')] }, SPACE: { items: [bin('White_Space')] }, LOWER: { items: [bin('Lowercase')] }, UPPER: { items: [bin('Uppercase')] },
  POSIXALNUM: { items: [bin('Alphabetic'), range(0x30, 0x39)] }, POSIXDIGIT: { items: [range(0x30, 0x39)] }, POSIXXDIGIT: { items: [range(0x30, 0x39), range(0x41, 0x46), range(0x61, 0x66)] },
  XDIGIT: { items: [gc('Nd'), bin('Hex_Digit')] }, ANY: { items: [list([0, MAX_CP])] }, CNTRL: { items: [gc('Cc')] }, ASSIGNED: { items: [gc('Cn')], neg: true }, CASEDLETTER: { items: [gc('LC')] },
};

/** Characters that become more than one when case is fully ignored, with what they become: "ß" is "ss". */
let expanding: Map<number, string> | null = null;
const expansions = (): Map<number, string> => {
  if (expanding) return expanding;
  expanding = new Map([[0x1e9e, 'ss'], [0x130, 'i\u0307']]);
  for (let c = 0xdf; c <= 0xfb17; c++) {
    const up = String.fromCodePoint(c).toUpperCase();
    if ([...up].length > 1) expanding.set(c, up.toLowerCase());
  }
  return expanding;
};

/** A flag that holds for the whole pattern was found inside it, so reading starts again with it. */
class Again extends Error {
  flag: string;
  constructor(flag: string) {
    super();
    this.flag = flag;
  }
}

/** Whether all lists that hold some case of a letter hold the same cases of it. Then it does not matter when the other cases are added. */
const oneCase = (lists: Range[][], fold: Fold): boolean => {
  const seen = new Set<number>();
  return lists.every((list) => closeOver(list, fold).every(([lo, hi]) => {
    for (let c = lo; c <= hi; c++) {
      if (seen.has(c) || variants(c, fold).length < 2) continue;
      const group = [c];
      for (const x of group) for (const v of variants(x, fold)) if (!group.includes(v)) group.push(v);
      for (const x of group) seen.add(x);
      const held = lists.map((l) => group.filter((x) => inRanges(l, x)).join()).filter((x) => x !== '');
      if (new Set(held).size > 1) return false;
    }
    return true;
  }));
};

export class RegexModuleParser extends Parser {
  flags: string;
  /** The V flag, or (?V1) in the pattern: classes in classes, and full case folding. */
  v1: boolean;
  /** Flags i and f together: one character can match several. */
  full: boolean;
  /** References to groups that have not finished, which match only what an earlier pass of a loop left there. */
  early: { node: Node; start: number }[] = [];
  /** Groups whose name was already taken. */
  again: Extract<Node, { t: 'group' }>[] = [];
  /** Group numbers in the pattern, checked once all groups are known. */
  asked: { n: number; start: number }[] = [];
  named = new Map<number, string>();
  fullChars = new Set<Node>();
  fullAt: number | null = null;
  /** The first such character under the ASCII flag. */
  fullAscii: number | null = null;

  constructor(src: string, flags: string) {
    super(src, flags, 'pyregex');
    this.flags = flags;
    this.v1 = flags.includes('V');
    if ([...'aLu'].filter((f) => flags.includes(f)).length > 1) this.fail('The flags a, L and u cannot be used together', 0);
    this.encoding = flags.includes('a') ? 'a' : flags.includes('u') ? 'u' : null;
    this.full = this.v1 || flags.includes('f');
    for (const f of flags) this.hardFlag(f, 0);
  }

  static read(src: string, flags: string) {
    for (;;) {
      try {
        return new RegexModuleParser(src, flags).parse();
      } catch (e) {
        if (!(e instanceof Again)) throw e;
        flags += e.flag;
      }
    }
  }

  /** Flags that change how the whole engine works. */
  hardFlag(f: string, at: number): void {
    const why: Record<string, string> = {
      L: 'The LOCALE flag only works on bytes patterns and depends on the machine, so it cannot be converted.',
      p: 'The POSIX flag (p) asks for the longest match instead of the first one. Other engines have no such switch.',
      r: 'The REVERSE flag (r) searches from the end of the text. Other engines have no such switch.',
      w: 'The WORD flag (w) uses the Unicode rules for words and line ends. Other engines have no such switch.',
    };
    if (why[f] && !this.notes.some((n) => n.message === why[f])) this.cannot('regex-flag', why[f]!, at);
  }

  override scanGroups(): void {}
  override get fold(): Fold | null { return !this.st.i ? null : this.st.a ? 'ascii' : 'pyregex'; }

  override parse(): Parsed {
    const parsed = super.parse();
    for (const { n, start } of this.asked) if (n < 0 || n > this.groupCount) this.fail(`Group ${n} does not exist`, start);
    const inLoop = (e: Node) => some(parsed.node, (n) => n.t === 'quant' && n.max > 1 && some(n.body, (x) => x === e));
    const calls = some(parsed.node, (n) => n.t === 'call');
    for (const e of this.early) if (calls || inLoop(e.node)) this.cannot('forward-reference', 'This refers to a group that has not finished yet. In a loop the regex module uses the text from an earlier pass; the other engines cannot do that.', e.start);
    walk(parsed.node, (n) => { if (n.t === 'call' && (this.defined.get(n.n) ?? 0) > 1) this.fail(`Group ${n.n} is written more than once, so it cannot be called`, n.span?.[0] ?? 0); });
    this.separate(parsed);
    this.fullCase(parsed.node);
    // A search starts by asking which characters can come first, and there the same happens to \P{...}.
    if (some(parsed.node, (n) => n.t === 'alt' || n.t === 'cond' || (n.t === 'quant' && n.min === 0)))
      walk(parsed.node, (n) => { if (n.t === 'set' && n.neg && this.loose.has(n.items)) this.caseDepends(n); });
    this.scopedCase(parsed.node);
    const behind = new Set<number>();
    walk(parsed.node, (n) => { if (n.t === 'look' && !n.ahead) for (const g of captures(n.body)) behind.add(g); });
    walk(parsed.node, (n) => {
      if (n.t === 'call' && behind.has(n.n)) this.cannot('recursion', 'The regex module can miss matches when a group is called that stands inside a lookbehind. Write the group out where it is called.', n.span?.[0] ?? 0);
      if (n.t === 'look' && !n.ahead && some(n.body, (x) => x.t === 'call')) this.cannot('recursion', 'The regex module can miss matches when a group is called inside a lookbehind. Write the group out there.', n.span?.[0] ?? n.at ?? 0);
      if ((n.t === 'atomic' || (n.t === 'quant' && (n.kind === 'possessive' || n.max > 1))) && some(n.body, (x) => x.t === 'keep')) this.cannot('reset-start', 'The regex module can report a wrong start when \\K sits inside an atomic group or a repeat. Move the \\K out of it.', n.span?.[0] ?? 0);
    });
    for (const n of parsed.notes) if (n.index !== undefined) n.spans ??= [[n.index, this.ends.get(n.index) ?? Math.min(n.index + 1, this.src.length)]];
    return parsed;
  }

  /** Gives each further group with a known name a number of its own, as the other engines do, and remembers the real one. */
  separate(parsed: Parsed): void {
    if (!this.again.length) return;
    const real = (parsed.oneGroup = new Map<number, number>());
    for (const g of this.again) {
      const n = this.groupCount + real.size + 1;
      real.set(n, g.n);
      this.shared.set(g.name!, [...(this.shared.get(g.name!) ?? [g.n]), n]);
      g.n = n;
    }
    const name = [...this.shared.keys()].map((x) => `"${x}"`).join(', ');
    this.notes.push({ kind: 'differs', code: 'one-group', message: `Several groups are called ${name}. In the regex module they are one group with one number, which holds the text of the last one that matched. Elsewhere each has a number of its own, so later numbers move and you have to read the one that matched.`, index: this.again[0]!.span?.[0] ?? 0, ask: { pattern: '(?<n>a)|(?<n>b)', flags: '', input: 'b' } });
    const inside = (root: Node, x: Node): Node[] | null => {
      if (root === x) return [root];
      for (const c of children(root)) {
        const way = inside(c, x);
        if (way) return [root, ...way];
      }
      return null;
    };
    const users: Extract<Node, { t: 'call' | 'backref' | 'cond' }>[] = [];
    walk(parsed.node, (n) => { if (n.t === 'call' || n.t === 'backref' || n.t === 'cond') users.push(n); });
    for (const x of users) {
      const all = [...this.shared.values()].find((v) => v[0] === x.n);
      if (!all) continue;
      // Fine when every other group with the name is in another alternative, which no loop can bring back.
      const way = inside(parsed.node, x)!;
      const looped = way.some((w) => w.t === 'quant' && w.max > 1);
      const reach = all.filter((g) => !way.some((w, k) => w.t === 'alt' && w.items.some((y) => y !== way[k + 1] && captures(y).includes(g))));
      if (x.t !== 'call' && !looped && reach.length === 1) x.n = reach[0]!;
      else this.cannot('shared-group', `Several groups are called "${this.named.get(x.n)}", and this can refer to more than one of them. In the regex module they are one group, which holds the text of the last one that matched. Other engines cannot refer to that.`, x.span?.[0] ?? 0);
    }
  }

  /** Says so when "ß" can match "ss" or the other way round. */
  fullCase(root: Node): void {
    if (this.fullAscii !== null)
      this.notes.push({ kind: 'differs', code: 'full-case', message: 'With full case folding and the ASCII flag together, the regex module can miss a text that holds a character such as "ß", even where it is the same as in the pattern. The converted pattern finds it. Text without such letters is not affected.', index: this.fullAscii, ask: { pattern: '(?:sß|k)', flags: 'iaf', input: 'sß' } });
    if (!this.fullChars.size && this.fullAt === null) return;
    const all = [...expansions().values()];
    const groups = groupBodies(root);
    let hit = this.fullAt !== null;
    walk(root, (n) => {
      if (n.t === 'char' && this.fullChars.has(n) && expansions().has(n.cp)) hit = true;
      if (n.t === 'backref' && n.i === 'pyregex' && textKind(groups.get(n.n) ?? { t: 'dot', excl: 'none' }) !== 'caseless') hit = true;
      // A piece of such a text is enough: next to other parts the module may still join it up.
      if (n.t === 'seq')
        n.items.forEach((x, k) => {
          const y = n.items[k + 1];
          const low = (c: Node | undefined) => (c?.t === 'char' && this.fullChars.has(c) ? variants(c.cp, 'pyregex').map((v) => String.fromCodePoint(v)) : []);
          if (low(x).some((a) => low(y).some((b) => all.some((e) => e.includes(a + b))))) hit = true;
        });
    });
    if (hit) this.notes.push({ kind: 'differs', code: 'full-case', message: 'With full case folding (the f flag, and always in version 1), one character can match several: "ß" matches "ss", and the other way round. Other engines compare one character with one. Text without such letters is not affected.', ask: { pattern: 'ß', flags: 'if', input: 'ss' } });
  }

  override checkLookbehinds(): void {} // any length will do

  override skipLayout(): void {
    for (;;) {
      const c = this.peek();
      if (c !== undefined && /[\t-\r\x1c- \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(c)) this.pos++;
      else if (c === '#') {
        const e = this.src.indexOf('\n', this.pos);
        this.pos = e < 0 ? this.src.length : e + 1;
      } else return;
      this.droppedLayout = true;
    }
  }

  override skipNothing(): void {
    for (;;) {
      const before = this.pos;
      if (this.st.x) this.skipLayout();
      const m = /^\(\?#(?:\\[^]|[^\\)])*/.exec(this.src.slice(this.pos));
      if (m) {
        this.pos += m[0].length;
        this.close();
        this.droppedLayout = true;
      }
      if (this.pos === before) return;
    }
  }

  /** With the x flag, layout is skipped inside names and counts as well. */
  compact(s: string): string { return this.st.x ? s.replace(/\s+/g, '') : s; }

  // --- repeats ---

  override quantifier(): { min: number; max: number } | null {
    if (this.peek() !== '{') return super.quantifier();
    const m = (this.st.x ? /^\{([\d\s]*)(,([\d\s]*))?\}/ : /^\{(\d*)(,(\d*))?\}/).exec(this.src.slice(this.pos));
    const lo = this.compact(m?.[1] ?? '');
    const hi = this.compact(m?.[3] ?? '');
    if (!m || (m[2] === undefined && lo === '')) return null;
    const min = Number(lo || 0);
    const max = m[2] === undefined ? min : hi ? Number(hi) : Infinity;
    if (max < min) this.fail('The smallest count is above the largest');
    if (min >= 0xffffffff || (max !== Infinity && max >= 0xffffffff)) this.fail('Repeat count too big');
    this.pos += m[0].length;
    return { min, max };
  }

  /** {e<=1}, {i,d<2}, {2i+1d<=4:[a-z]} and so on. */
  fuzzy(): boolean {
    const m = /^\{\s*\d*[<=\s]*[deis][-+\d<=deis,\s]*(?::(?:\\.|\[(?:\\.|[^\]])*\]|[^]))?\}/.exec(this.src.slice(this.pos));
    // After a letter that stands for a limit the module insists on the rest, so {item} is a mistake there and {name} is plain text.
    if (!m && /^\{\s*[deis][^,<]/.test(this.src.slice(this.pos))) this.fail('A "{" followed by d, e, i or s is read as a fuzzy limit here. Write \\{ for the character');
    if (m && /^\{[deis]{2,}\}$/.test(m[0])) this.fail('A "{" followed by d, e, i or s is read as a fuzzy limit here. Write \\{ for the character');
    if (!m) return false;
    this.cannot('fuzzy', `${m[0]} allows mistakes in the matched text (fuzzy matching). Only the regex module can do that.`, this.pos);
    this.pos += m[0].length;
    return true;
  }

  override quantified(node: Node): Node {
    for (;;) {
      this.skipNothing();
      // Flags on their own produce nothing, so a repeat after them belongs to what stands before.
      if (!/^\(\?((V[01]|[abefiLmprsuwx])+(-[abefiLmprsuwx]+)?|-[abefiLmprsuwx]+)\)/.test(this.src.slice(this.pos))) break;
      const at = this.pos;
      this.pos += 2;
      this.scopedFlags(at);
    }
    if (this.fuzzy()) return node;
    const qpos = this.pos;
    const q = this.quantifier();
    if (!q) return node;
    this.skipNothing();
    const kind = this.eat('?') ? 'lazy' : this.eat('+') ? 'possessive' : 'greedy';
    this.skipNothing();
    const again = this.pos;
    if (this.quantifier()) this.fail('Multiple repeat', again);
    this.ends.set(qpos, this.pos);
    return { t: 'quant', ...q, kind, body: node };
  }

  // --- groups ---

  override name(end: string): string {
    const at = this.pos;
    const raw = this.compact(this.until(end, 'group name'));
    if (!/^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(raw)) this.fail(`Bad group name "${raw}"`, at);
    return raw;
  }

  /** A second group with a name that is already taken gets the number of the first. */
  override capture(name: string | null, start: number): Node {
    let n = name === null ? undefined : this.names.get(name);
    const known = n !== undefined;
    if (n === undefined) {
      do n = ++this.groupCount;
      while (name !== null && this.named.has(n));
      if (name !== null) {
        this.names.set(name, n);
        this.named.set(n, name);
      }
    } else if (this.open.includes(n)) this.cannot('shared-group', `A group called "${name}" stands inside another with that name. The other engines cannot do that.`, start);
    this.defined.set(n, (this.defined.get(n) ?? 0) + 1);
    this.open.push(n);
    const body = this.alternatives();
    this.open.pop();
    this.close();
    this.closed.add(n);
    const node = { t: 'group' as const, n, name, body };
    if (known) this.again.push(node);
    return node;
  }

  override resetAlternatives(): Node {
    const from = this.groupCount;
    const start = this.pos;
    const { leaky } = this;
    this.leaky = true;
    const node = super.resetAlternatives();
    this.leaky = leaky;
    const odd = (node.t === 'alt' ? node.items : [node]).some((x) => captures(x).some((g, k) => g !== from + 1 + k));
    if (odd) this.cannot('branch-reset', 'The names in this (?|...) give its groups numbers that other engines would not give them. Use (?:...) with groups of their own.', start - 3);
    // Here it is normal that groups share a number, and the same name for it is fine.
    else this.again = this.again.filter((g) => !some(node, (x) => x === g));
    return node;
  }

  override group(start: number): { node: Node; repeatable: boolean } | null {
    const done = (node: Node, repeatable = true) => ({ node, repeatable });
    if (this.peek() === '*' && /^\*[\p{L}]/u.test(this.src.slice(this.pos))) {
      const word = this.until(')', 'verb').slice(1);
      if (word === 'F' || word === 'FAIL') return done({ t: 'look', ahead: true, neg: true, body: { t: 'empty' }, at: start });
      if (word !== 'PRUNE' && word !== 'SKIP') this.fail(`Unknown verb (*${word})`, start);
      return done({ t: 'verb', k: word as 'SKIP' });
    }
    if (!this.eat('?')) return done(this.capture(null, start));
    if (this.eat(':')) return done(this.inner());
    if (this.eat('>')) return done({ t: 'atomic', body: this.inner() });
    for (const [text, ahead, neg] of [['=', true, false], ['!', true, true], ['<=', false, false], ['<!', false, true]] as const)
      if (this.eat(text)) return done({ t: 'look', ahead, neg, body: ahead ? this.innerLook() : this.innerBehind(), at: start });
    if (this.eat('<') || this.eat('P<')) return done(this.capture(this.name('>'), start));
    if (this.eat('P=')) return done(this.byName(this.compact(this.until(')', 'group name')), start)!);
    if (this.eat('|')) return done(this.resetAlternatives());
    if (this.eat('(')) return done(this.conditional(start));
    if (this.eat('&') || this.eat('P>') || this.eat('P&')) return done(this.call(this.name(')'), start));
    const m = /^(R|\d+|[+-]\d+)\)/.exec(this.src.slice(this.pos));
    if (m) {
      this.pos += m[0].length;
      return done(this.call(m[1]!, start));
    }
    const node = this.scopedFlags(start);
    return node ? done(node) : null;
  }

  override call(what: string, start: number): Node {
    const node: Extract<Node, { t: 'call' }> = { t: 'call', n: 0 };
    if (what === 'R') return node;
    if (!/^[+-]?\d+$/.test(what)) {
      this.pendingNames.push({ name: what, index: start, node });
      return node;
    }
    node.n = what[0] === '-' ? this.groupCount + 1 + Number(what) : what[0] === '+' ? this.groupCount + Number(what) : Number(what);
    if (node.n < (/^\d/.test(what) ? 0 : 1)) this.fail(`Call to group ${what}, which does not exist`, start);
    this.asked.push({ n: node.n, start });
    return node;
  }

  override scopedFlags(start: number): Node | null {
    const m = /^((?:V[01]|[a-zA-Z])*)(-((?:V[01]|[a-zA-Z])*))?([:)])/.exec(this.src.slice(this.pos));
    if (!m) this.fail('Unknown group syntax (?', start);
    const split = (s: string): string[] => s.match(/V[01]|./g) ?? [];
    const [on, off] = [split(m[1]!), split(m[3] ?? '')];
    const unknown = [...on, ...off].find((f) => !/^([abefiLmprsuwx]|V[01])$/.test(f));
    if (unknown) this.fail(`Unknown inline flag "${unknown}"`, start);
    if (m[2] !== undefined && off.length === 0) this.fail('Missing flag after -', start);
    if (off.some((f) => /^([bepr]|V.)$/.test(f))) this.fail('A flag for the whole pattern cannot be turned off', start);
    if (on.some((f) => off.includes(f))) this.fail('Inline flag turned on and off', start);
    if (on.includes('V0') && this.v1) this.fail('V0 and V1 cannot be used together', start);
    for (const f of on.map((x) => (x === 'V1' ? 'V' : x))) if (/^[beprV]$/.test(f) && !this.flags.includes(f)) throw new Again(f);
    const encodings = on.filter((f) => 'aLu'.includes(f));
    if (encodings.length > 1 && m[4] === ')' && this.depth === 1) this.fail('The flags a, L and u cannot be used together', start);
    const st: State = { ...this.st };
    const wasFull = this.full;
    let full = this.full;
    for (const [fs, v] of [[on, true], [off, false]] as const)
      for (const f of fs) {
        if ('imsx'.includes(f)) st[f as 'i'] = v;
        else if (f === 'f') full = v;
        else if (v) this.hardFlag(f, start);
        else if (f === 'w' || f === 'L') this.hardFlag(f, start);
      }
    if (encodings.length) st.a = encodings.includes('a');
    else if (off.includes('a')) st.a = false;
    this.pos += m[0].length;
    if (m[4] === ')' && this.depth === 1 && encodings.length) {
      const now = encodings[0] === 'a' ? 'a' : 'u';
      if ((this.encoding ?? now) !== now) this.fail('The flags a, L and u cannot be used together', start);
      this.encoding = now;
    }
    if (m[4] === ')' && this.depth === 1 && st.a !== this.st.a) {
      // Outside every group a or u ends up as the flag of the whole pattern, and reaches back to parts of what came before.
      if (st.a && /^(\(\?[a-zA-Z01]+\))*$/.test(this.src.slice(0, start)) && !/[au]/.test(this.flags)) throw new Again('a');
      this.cannot('leaking-flags', 'Set in the middle of the pattern, this flag also changes some of what comes before it in the regex module. Put it at the start, or write (?a:...) around the part it is meant for.', start);
    }
    if (m[4] === ')') {
      if (this.leaky) this.cannot('leaking-flags', 'The regex module keeps flags that are set here even after the group has ended. Write them as (?i:...) around the part they are meant for.', start);
      this.st = st; // lasts until the enclosing group ends
      if (full !== wasFull) this.full = full;
      return null;
    }
    const saved = this.st;
    this.st = st;
    this.full = full;
    const body = this.inner();
    this.st = saved;
    this.full = wasFull;
    return body;
  }
  /** Properties that match other characters when they are on their own than in a class with more items. */
  loose = new WeakSet<SetItem[]>();

  /** With case ignored the module turns alternatives of one character, also after a shared beginning, into one class. */
  merged(node: Node): void {
    if (node.t !== 'alt' || node.reset) return;
    const last = (n: Node): Node => (n.t === 'seq' && n.items.length ? last(n.items[n.items.length - 1]!) : n);
    const ends = node.items.map(last);
    const open = ends.find((n) => n.t === 'set' && this.loose.has(n.items));
    if (open && ends.filter((n) => n.t === 'char' || n.t === 'set').length > 1) this.caseDepends(open);
  }

  /**
   * To find where a match can start, the module joins the first characters of all branches.
   * When only some of them ignore case, it then treats [^ab] as if it did too.
   */
  scopedCase(root: Node): void {
    if (!some(root, (n) => n.t === 'alt' || n.t === 'cond' || (n.t === 'quant' && n.min === 0))) return;
    if (!some(root, (n) => (n.t === 'char' || n.t === 'set' || n.t === 'backref') && n.i !== null)) return;
    const odd = (n: Node) => n.t === 'set' && n.i === null && (n.neg || n.items.some((x) => x.t !== 'range' && x.neg));
    walk(root, (n) => {
      if (odd(n) && !this.notes.some((x) => x.code === 'scoped-case'))
        this.notes.push({ kind: 'differs', code: 'scoped-case', message: 'Only part of this pattern ignores case. The regex module then can miss a match of a class such as [^ab] in another part of it: (?i:x)|[^ab] does not find "B". The converted pattern finds it.', index: n.span?.[0] ?? 0, ask: { pattern: '(?i:x)|[^ab]', flags: '', input: 'B' } });
    });
  }

  caseDepends(n: Node): void {
    if (this.notes.some((x) => x.code === 'property-case')) return;
    this.notes.push({ kind: 'differs', code: 'property-case', message: 'With the i flag, a property on its own sometimes matches the other cases of its characters in the regex module, and sometimes not. That depends on what stands next to it: x|\\p{Greek} also finds the micro sign, because its other case is Greek. The converted pattern looks at the character itself. Only a few rare characters are affected. In a class such as [x\\p{Greek}] the module always counts the other cases, and so does the conversion.', index: n.span?.[0] ?? 0, ask: { pattern: 'x|\\p{Greek}', flags: 'i', input: '\u00b5' } });
  }

  override alternatives(): Node {
    const { full, leaky } = this;
    this.leaky = this.leakNext;
    this.leakNext = false;
    this.depth++;
    const node = super.alternatives();
    this.depth--;
    this.merged(node);
    Object.assign(this, { full, leaky });
    return node;
  }
  /** Inside (?|...) and after a lookaround condition, flags are not put back at the end. */
  leaky = false;
  leakNext = false;
  depth = 0;
  /** The a or u that holds for the whole pattern, once one was given. */
  encoding: 'a' | 'u' | null = null;
  /** How many times each group number is written. */
  defined = new Map<number, number>();

  override conditional(start: number): Node {
    const at = this.pos;
    if (this.peek() === '?') {
      const cond = this.group(at - 1)?.node;
      if (cond?.t !== 'look') this.fail('Only a group or a lookaround can be asked about', start);
      this.leakNext = true;
      const [yes, no] = this.branches();
      return { t: 'alt', items: [seq([cond, yes]), seq([{ ...cond, neg: !cond.neg }, no])] };
    }
    const ref = this.compact(this.until(')', 'condition'));
    const node = { t: 'cond' as const, n: 0, yes: { t: 'empty' } as Node, no: { t: 'empty' } as Node };
    if (/^\d+$/.test(ref)) {
      node.n = Number(ref);
      if (node.n < 1) this.fail('Group 0 cannot be asked about', at);
      this.asked.push({ n: node.n, start: at });
    } else {
      if (!/^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(ref)) this.fail(`Bad group name "${ref}"`, at);
      const body = this.src.slice(this.pos);
      if (ref === 'DEFINE' && !/\(\?P?<DEFINE>/.test(this.src) && body !== '') {
        const inside = this.inner();
        if (inside.t === 'alt' && !inside.reset) {
          if (inside.items.length > 2) this.fail('A DEFINE group has more than two branches', at);
          this.cannot('define', 'A DEFINE group with a "|" gives results in the regex module that do not follow from its documentation. Put the | inside the groups.', at);
        }
        return { t: 'quant', min: 0, max: 0, kind: 'greedy', body: inside };
      }
      this.pendingNames.push({ name: ref, index: at, node });
    }
    [node.yes, node.no] = this.branches();
    return node;
  }

  // --- references ---

  override ref(n: number, start: number): Node {
    this.asked.push({ n, start });
    const open = this.open.includes(n);
    if (open && !this.v1) this.fail(`Cannot refer to group ${n} before it has finished`, start);
    if (this.closed.has(n) && !open) return { t: 'backref', n, i: this.fold, span: [start, this.pos] };
    const node: Node = { t: 'never' };
    this.early.push({ node, start });
    this.ahead?.push({ node, n, span: [start, this.pos] });
    this.notes.push({ kind: 'safe', code: 'forward-reference', index: start, message: `This refers to group ${n}, which has not matched yet. In the regex module that never matches, so it was written as something that always fails.` });
    return node;
  }

  /** References in the lookbehind being read, to a group further to the right. That group is matched first. */
  ahead: { node: Node; n: number | string; span: [number, number] }[] | null = null;
  override innerBehind(): Node {
    const outer = this.ahead;
    const found: NonNullable<typeof this.ahead> = (this.ahead = []);
    const body = super.innerBehind();
    this.ahead = outer;
    const inside = new Set(captures(body));
    for (const { node, n, span } of found) {
      const no = typeof n === 'string' ? this.names.get(n) : n;
      if (no === undefined || !inside.has(no) || this.open.includes(no)) continue;
      // The same group can stand in a lookahead in here, which is read the other way.
      if (some(body, (x) => x.t === 'look' && x.ahead && (some(x, (y) => y === node) || captures(x).includes(no)))) {
        this.cannot('forward-reference', 'This refers to a group that has not finished yet, across a lookaround that is matched in the other direction.', span[0]);
        continue;
      }
      Object.assign(node, { t: 'backref', n: no, i: this.fold, span });
      this.early = this.early.filter((e) => e.node !== node || this.looped(body, node));
      const at = this.notes.findIndex((x) => x.code === 'forward-reference' && x.index === span[0]);
      if (at >= 0) this.notes.splice(at, 1);
    }
    return body;
  }
  looped(body: Node, node: Node): boolean { return some(body, (x) => x.t === 'quant' && x.max > 1 && some(x.body, (y) => y === node)); }
  /** (?P=name), (?P=1) and \g<name>. */
  byName(name: string, start: number): Node {
    if (/^\d+$/.test(name) && Number(name) > 0) return this.ref(Number(name), start);
    if (!/^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(name)) this.fail(`Bad group name "${name}"`, start);
    const n = this.names.get(name);
    if (n !== undefined) return this.ref(n, start);
    // The group comes later, or not at all.
    const all = [...this.src.matchAll(/\(\?P?<(?![=!])([^>)]*)>/g)].some((m) => this.compact(m[1]!) === name);
    if (!all) this.fail(`Unknown group name "${name}"`, start);
    const node: Node = { t: 'never' };
    this.early.push({ node, start });
    this.ahead?.push({ node, n: name, span: [start, this.pos] });
    this.notes.push({ kind: 'safe', code: 'forward-reference', index: start, message: `This refers to group "${name}", which has not matched yet. In the regex module that never matches, so it was written as something that always fails.` });
    return node;
  }

  // --- atoms ---

  override atom(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.peek()!;
    const out = (node: Node) => ({ node, repeatable: true });
    switch (c) {
      case '^':
        this.pos++;
        return out({ t: 'assert', k: this.st.m ? 'bolLf' : 'bos' });
      case '$':
        this.pos++;
        return out({ t: 'assert', k: this.st.m ? 'eolLf' : 'eosnl' });
      case '{':
        if (this.quantifier()) this.fail('Nothing to repeat', start);
        if (this.fuzzy()) this.fail('Nothing for the fuzzy setting to apply to', start);
    }
    return super.atom();
  }

  override char(cp: number): Node {
    const n: Node = { t: 'char', cp, i: this.fold };
    if (this.full && n.i === 'pyregex') this.fullChars.add(n);
    if (this.full && n.i === 'ascii' && n.cp > 127 && expansions().has(n.cp)) this.fullAscii ??= this.pos;
    return n;
  }

  override escape(): { node: Node; repeatable: boolean } | null {
    const start = this.pos;
    const c = this.src[this.pos + 1];
    if (c === undefined) this.fail('Pattern ends with a backslash');
    const two = (node: Node) => {
      this.pos += 2;
      return { node, repeatable: true };
    };
    const word = (ahead: boolean, neg: boolean): Node => ({ t: 'look', ahead, neg, body: this.shorthandSet('w', false) });
    switch (c) {
      case 'A': return two({ t: 'assert', k: 'bos' });
      case 'Z':
      case 'z': return two({ t: 'assert', k: 'eos' });
      case 'b':
      case 'B': return two({ t: 'wordb', neg: c === 'B', mode: this.st.a ? 'ascii' : 'pyregex' });
      case 'm': return two(seq([word(false, true), word(true, false)]));
      case 'M': return two(seq([word(false, false), word(true, true)]));
      case 'K': return two(this.looking ? this.cannot('reset-start', '\\K inside a lookaround works only in the regex module.', start) : { t: 'keep' });
      case 'G': {
        const node: Node = { t: 'assert', k: 'search' };
        this.gSeen.push(node);
        return two(node);
      }
      case 'X': return two(this.st.a ? { t: 'dot', excl: 'none' } : { t: 'grapheme' }); // with the a flag, one code point
      case 'R': return two({ t: 'atomic', body: { t: 'alt', items: [seq([{ t: 'char', cp: 13, i: null }, { t: 'char', cp: 10, i: null }]), { t: 'set', neg: false, i: null, items: [range(10, 13), range(0x85), range(0x2028, 0x2029)] }] } });
      case 'L': {
        this.pos += 2;
        if (!this.eat('<')) this.fail('\\L must be followed by a name in <>', start);
        return { node: this.cannot('named-list', `\\L<${this.until('>', '\\L<')}> stands for a list of words that the program passes in. Write the words into the pattern as alternatives.`, start), repeatable: true };
      }
      case 'g': {
        const m = /^\\g<([^)>]+)>/.exec(this.src.slice(this.pos));
        const name = this.compact(m?.[1] ?? '');
        const number = /^\d+$/.test(name);
        const open = !this.v1 && this.open.includes(number ? Number(name) : (this.names.get(name) ?? -1));
        if (m && !open && (number ? Number(name) > 0 : /^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(name))) {
          this.pos += m[0].length;
          return { node: this.byName(name, start), repeatable: true };
        }
        this.pos += 2;
        return this.literal(0x67);
      }
    }
    const short = this.shortClass();
    if (short) return { node: short, repeatable: true };
    if (/[1-9]/.test(c)) {
      const ds = /^\d{1,2}/.exec(this.src.slice(this.pos + 1))![0];
      const octal = /^[0-7]{3}/.exec(this.src.slice(this.pos + 1))?.[0];
      if (octal) {
        this.pos += 4;
        return this.literal(parseInt(octal, 8) & (this.st.a ? 0xff : 0x1ff));
      }
      this.pos += 1 + ds.length;
      return { node: this.ref(Number(ds), start), repeatable: true };
    }
    return this.literal(this.oneChar(false));
  }

  /** An escape that stands for one character. */
  oneChar(inClass: boolean): number {
    const start = this.pos;
    const c = this.src[this.pos + 1];
    if (c === undefined) this.fail('Pattern ends with a backslash');
    const simple: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
    if (c in simple) {
      this.pos += 2;
      return simple[c]!;
    }
    const digits = { x: 2, u: 4, U: 8 }[c];
    if (digits) {
      this.pos += 2;
      return this.codePoint(this.hex(digits), start);
    }
    if (c === 'N') {
      const m = /^\\N\{([A-Za-z0-9 -]*)\}/.exec(this.src.slice(this.pos));
      this.pos += m ? m[0].length : 2;
      if (m) this.cannot('named-character', `Look up the code point of "${m[1]}" and write it as \\uXXXX. This tool does not carry the Unicode name table.`, start);
      return m ? 0 : 0x4e;
    }
    if (c === 'p' || c === 'P') {
      this.pos += 2; // not a property, so the letter itself
      return c.charCodeAt(0);
    }
    if (/\d/.test(c)) {
      const m = /^[0-7]{1,3}/.exec(this.src.slice(this.pos + 1));
      if (!m) this.fail(`Bad escape \\${c}`, start);
      this.pos += 1 + m[0].length;
      return parseInt(m[0], 8);
    }
    if (/[a-zA-Z]/.test(c)) this.fail(`Unknown escape \\${c}${inClass ? ' in a character class' : ''}`, start);
    this.pos++;
    return this.takeChar();
  }

  // --- classes ---

  shorthandSet(k: 'd' | 'w' | 's' | 'h', neg: boolean): Node {
    const { a } = this.st;
    if (k === 'h') this.scopedAscii('\\h', this.pos - 2);
    if (k === 'h') return { t: 'set', neg, i: null, items: a ? [range(9), range(32)] : BLANK.items };
    return { t: 'set', neg: false, i: null, items: [{ t: 'esc', k, mode: a ? 'ascii' : k === 'd' ? 'uni' : 'pyregex', neg }] };
  }

  /** Some classes do not listen to (?a:...) and (?u:...), only to the flag for the whole pattern. */
  scopedAscii(what: string, start: number): void {
    if (this.st.a !== this.flags.includes('a')) this.cannot('scoped-ascii', `Where the a or u flag is set inside the pattern, the regex module does not use it for ${what}. Set the flag for the whole pattern, or write the characters out.`, start);
  }

  /** \d, \w, \s, \h and \p{...} as a node, or null when the escape is something else. */
  shortClass(): Node | null {
    const start = this.pos;
    const c = this.src[this.pos + 1]!;
    const lower = c.toLowerCase();
    if ('dws'.includes(lower) || c === 'h') {
      this.pos += 2;
      return this.shorthandSet(lower as 'd', c !== lower);
    }
    if (lower !== 'p') return null;
    const m = /^\\[pP](?:([CLMNPSZ])|\{(\^?)([\w &.-]*)(?:[:=]([\w &./-]*))?\})/.exec(this.src.slice(this.pos));
    if (!m) return null;
    this.pos += m[0].length;
    const node = this.property(m[4]?.trim() ? m[3]! : null, m[1] ?? (m[4]?.trim() || m[3]!), (c === 'P') !== (m[2] === '^'), false, start);
    return node;
  }

  property(key: string | null, value: string, neg: boolean, posix: boolean, start: number): Node {
    const plain = (s: string) => s.replace(/[_\- ]/g, '').toUpperCase();
    const k = key === null ? null : plain(key);
    const v = plain(value);
    let found: Class | null = null;
    const as = (p: Prop | null): Class | null => p && { items: [{ t: 'prop', prop: p, neg: false }] };
    const script = (s: string): Prop | null => {
      const p = parsePcreProp(`sc:${s}`);
      return p && { kind: 'sc', value: p.value };
    };
    if (k === null) {
      if (posix && ['ALNUM', 'DIGIT', 'PUNCT', 'XDIGIT'].includes(v)) found = NAMED[`POSIX${v}`]!;
      else if (NAMED[v]) found = NAMED[v]!;
      else {
        const p = parsePcreProp(value) ?? (v.startsWith('IS') ? parsePcreProp(value.replace(/^\s*i\s*s[\s_-]*/i, '')) : null);
        found = as(p?.kind === 'scx' ? { kind: 'sc', value: p.value } : p);
      }
    } else if (k === 'GC' || k === 'GENERALCATEGORY') {
      const p = parsePcreProp(value);
      found = v === 'ASSIGNED' ? NAMED.ASSIGNED! : p?.kind === 'gc' ? as(p) : null;
    } else if (k === 'SC' || k === 'SCRIPT') found = as(script(value));
    else if (k === 'SCX' || k === 'SCRIPTEXTENSIONS') found = as(parsePcreProp(`scx:${value}`));
    else if (/^(YES|Y|TRUE|T|NO|N|FALSE|F)$/.test(v)) {
      const p = NAMED[k] ?? as(parsePcreProp(key!));
      if (p) found = { ...p, neg: (p.neg ?? false) !== /^[NF]/.test(v) };
    }
    if (posix && v === 'PUNCT' && !this.st.a) {
      // Symbols that count as letters, such as "Ⓐ", are left out.
      const node = seq([{ t: 'look', ahead: true, neg: true, body: this.set([bin('Alphabetic')]) }, this.set([gc('P'), gc('S')])]);
      return neg ? this.invert(node) : node;
    }
    if (posix && v === 'PUNCT') found = { items: [gc('P'), gc('S')] };
    if (k === null && posix ? /^(ALNUM|DIGIT|PUNCT|XDIGIT)$/.test(v) || NAMED[v] : NAMED[v]) this.scopedAscii(posix ? `[:${value}:]` : `\\p{${value}}`, start);
    if (!found) {
      this.cannot('property', `\\p{${key === null ? '' : `${key}=`}${value}} is not a property this tool knows how to translate.`, start);
      return { t: 'never' };
    }
    if (this.st.i && this.st.a && found.items.some((it) => it.t === 'prop' && /^(L[ult]|(Lower|Upper)case)$/.test(it.prop.value)))
      this.cannot('cased-property', `With the i and a flags together, the regex module does not treat \\p{${value}} the same way everywhere. Write the letters as [a-zA-Z] instead.`, start);
    this.props = true;
    // With the a flag nothing outside ASCII has the property, and there the cases were dealt with above.
    if (this.spread && !this.st.a) {
      const holds = (c: number) => found!.items.some((it) => itemMatches(it, c)) !== (found!.neg ?? false);
      const extra = casedCodePoints().filter((c) => !holds(c) && variants(c, this.spread!).some(holds)).map((c): Range => [c, c]);
      const base: Node = { t: 'set', neg: found.neg ?? false, items: found.items, i: null };
      const all = extra.length ? this.union(base, { ...this.fromList(extra), i: null } as Node) : base;
      return neg ? this.invert(all) : all;
    }
    const raw = found;
    // When case is ignored, upper, lower and title case all stand for any of the three.
    if (this.st.i) found = { ...found, items: found.items.flatMap((it) => (it.t !== 'prop' ? [it] : it.prop.kind === 'gc' && /^L[ult]$/.test(it.prop.value) ? [gc('LC')] : /^(Lower|Upper)case$/.test(it.prop.value) ? [bin('Lowercase'), bin('Uppercase'), gc('Lt')] : [it])) };
    const node: Node = { t: 'set', neg: neg !== (found.neg ?? false), items: found.items, i: null };
    if (this.st.i && !this.st.a) {
      const { fold } = this;
      const has = (x: Class, c: number) => x.items.some((it) => itemMatches(it, c)) !== (x.neg ?? false);
      if (casedCodePoints().some((c) => has(found!, c) !== variants(c, fold!).some((v) => has(raw, v)))) this.loose.add(node.items);
    }
    // With the a flag nothing outside ASCII has the property.
    if (!this.st.a) return node;
    const inside: Range[] = [];
    for (let c = 0; c < 128; c++) if (found.items.some((it) => itemMatches(it, c)) !== (found.neg ?? false)) inside.push([c, c]);
    if (!inside.length) return neg ? { t: 'dot', excl: 'none' } : { t: 'never' };
    return { t: 'set', neg, items: [list(...normalise(inside))], i: null };
  }

  override charClass(start: number): Node {
    const saved = this.st;
    this.st = { ...saved, x: false };
    this.algebra = false;
    this.ops = [];
    this.props = false;
    this.leaves = [];
    this.turns = 0;
    const neg = this.eat('^');
    const from = this.pos;
    this.classFrom = from;
    const noted = this.notes.length;
    let value = this.v1 ? this.setOps(start, 0) : this.setUnion(start);
    const { fold } = this;
    if (fold && this.props && this.leaves.length > 1) {
      this.pos = from;
      this.notes.length = noted;
      this.spread = fold;
      value = this.v1 ? this.setOps(start, 0) : this.setUnion(start);
      this.spread = null;
    }
    if (this.algebra && fold && (this.turns || this.ops.some((o) => o.op !== '||'))) {
      const single = this.ops.length > 0 && this.ops.every((o) => o.nested === 0 && o.op === this.ops[0]!.op && o.op !== '||');
      this.pos = from;
      this.st.i = false;
      this.leaves = [];
      // With one operator, each side is asked whether it holds any case of the character. Otherwise the module works
      // out the class first and asks that at the end, but it may also merge nested classes, so the order must not matter.
      this.closing = single ? fold : null;
      this.direct = single || this.ops.every((o) => o.op === '||') ? fold : null;
      this.unsure = false;
      this.folding = fold;
      this.done = -1;
      value = this.setOps(start, 0);
      this.closing = this.direct = this.folding = null;
      this.st.i = true;
      const known = this.listed(value);
      const lists = this.leaves.map((x) => this.listed(x));
      if (known && !this.unsure && lists.every((x) => x !== null) && (single || this.ops.every((o) => o.op === '||') || oneCase(lists, fold))) value = { ...this.fromList(single ? known : closeOver(known, fold)), i: null } as Node;
      else if (!this.notes.some((n) => n.code === 'property')) this.cannot('set-case', 'Case is ignored here, and the parts that &&, -- or ~~ combine hold different cases of a letter, or Unicode properties and shorthands. Which cases are left then depends on how the regex module works inside. Write the class without the i flag.', start);
    }
    if (!this.eat(']')) this.fail('Unterminated character class', start);
    if (this.algebra) this.notes.push({ kind: 'safe', code: 'set-operations', message: 'Version 1 of the regex module allows classes inside classes and the operators ||, ~~, && and --. The class was worked out and written in plain form.', index: start });
    this.fullSet(value, neg, start);
    if (neg && /\\d(?=.*\\D)|\\D(?=.*\\d)|\\w(?=.*\\W)|\\W(?=.*\\w)|\\s(?=.*\\S)|\\S(?=.*\\s)|\\p(?=.*\\[PD])|\\P(?=.*\\[pd])|\\d(?=.*\\P)|\\D(?=.*\\p)/s.test(this.src.slice(from, this.pos)))
      this.cannot('opposite-items', 'This class is turned round with ^ and holds an item and its opposite, such as \\d and \\D. By its rules it matches nothing, but some versions of the regex module (seen in 2026.9.29) read it as "any character". Write (?!) for nothing, or [\\s\\S] for any character.', start);
    const node = neg ? this.invert(value) : value;
    this.st = saved;
    return node;
  }
  /** Set while a class with more than one item is read and case is ignored: each property then also matches the other cases of its characters. */
  spread: Fold | null = null;
  props = false;
  algebra = false;
  /** The operators of the class that is being read, and how many classes each one is nested in. */
  /** How many classes inside it are turned round with ^. */
  turns = 0;
  ops: { op: string; nested: number }[] = [];
  nested = 0;
  /** The pieces that the operators combine. */
  leaves: Node[] = [];
  /** Set while each side of an operator gets all the cases of its letters. */
  closing: Fold | null = null;
  /** Set while a class is worked out for which case is ignored. */
  folding: Fold | null = null;
  /** The same, when a class that is turned round can stand next to the outermost operator. */
  direct: Fold | null = null;
  unsure = false;

  /**
   * A class that is turned round, in another class, when case is ignored. Next to the outermost operator it leaves
   * out every case of its letters. Further in, that is only sure when it holds all the cases itself.
   */
  turned(inside: Node, from: number): Node {
    const known = this.folding && this.listed(inside);
    if (!known) return inside;
    const all = closeOver(known, this.folding!);
    if (JSON.stringify(all) === JSON.stringify(normalise(known))) return inside;
    const whole = /^(\]|\|\||~~|&&|--)/.test(this.src.slice(this.pos)) && /(\|\||~~|&&|--|^\^?)$/.test(this.src.slice(this.classFrom, from));
    const rest = complement(all);
    if (!this.direct || this.nested > 0 || (this.closing ? !whole : JSON.stringify(closeOver(rest, this.folding!)) !== JSON.stringify(rest))) this.unsure = true;
    this.done = this.pos;
    return { ...this.fromList(all), i: null } as Node;
  }
  /** Where a side ends that already has the right cases. */
  done = -1;
  /** Where the outermost class that is being read starts. */
  classFrom = 0;

  /** One side of an operator. */
  side(start: number, level: number): Node {
    const node = this.setOps(start, level);
    const known = this.closing && this.nested === 0 && this.done !== this.pos ? this.listed(node) : null;
    return known ? ({ ...this.fromList(closeOver(known, this.closing!)), i: null } as Node) : node;
  }

  /** With full case folding a class that holds "ß" also matches "ss". */
  fullSet(n: Node, neg: boolean, start: number): void {
    if (!this.full || neg || this.fold !== 'pyregex' || this.fullAt !== null) return;
    if (n.t !== 'set' || n.neg || [...expansions().keys()].some((c) => n.items.some((it) => itemMatches(it, c)))) this.fullAt = start;
  }

  /** x || y, then x ~~ y, then x && y, then x -- y, each binding tighter than the one before. */
  setOps(start: number, level: number): Node {
    const op = ['||', '~~', '&&', '--'][level];
    if (!op) return this.setUnion(start);
    const before = this.pos;
    let left = this.setOps(start, level + 1);
    if (this.closing && this.nested === 0 && this.src.startsWith(op, this.pos)) {
      const { leaves } = this;
      this.pos = before;
      left = this.side(start, level + 1);
      this.leaves = leaves;
    }
    while (this.eat(op)) {
      this.algebra = true;
      this.ops.push({ op, nested: this.nested });
      const right = this.side(start, level + 1);
      if (op === '||') left = this.union(left, right);
      else if (op === '&&') left = this.both(left, right);
      else if (op === '--') left = this.both(left, this.invert(right));
      else left = this.union(this.both(left, this.invert(right)), this.both(right, this.invert(left)));
    }
    return left;
  }

  setUnion(start: number): Node {
    const next = (): Node => {
      const open = this.v1 && this.at('[') && !/^\[:\^?[\w &.:=/-]*:\]/.test(this.src.slice(this.pos)) && this.src[this.pos + 1] !== '^';
      const node = this.setMember(start);
      if (!open) this.leaves.push(node);
      return node;
    };
    let all = next();
    while (!this.at(']') && !(this.v1 && /^(\|\||~~|&&|--)/.test(this.src.slice(this.pos, this.pos + 2)))) all = this.union(all, next());
    return all;
  }

  setMember(start: number): Node {
    const chars = (lo: number, hi = lo) => this.set([range(lo, hi)]);
    const lo = this.setItem(start);
    if (typeof lo !== 'number') return lo;
    const at = this.pos;
    if (!this.eat('-')) return chars(lo);
    if (this.v1 && this.at('-')) {
      this.pos = at;
      return chars(lo);
    }
    if (this.at(']')) return this.set([range(lo), range(0x2d)]);
    const hi = this.setItem(start);
    if (typeof hi !== 'number') return this.union(this.set([range(lo), range(0x2d)]), hi);
    if (lo > hi) this.fail('Range out of order in character class', at);
    return chars(lo, hi);
  }

  setItem(start: number): number | Node {
    const at = this.pos;
    const c = this.peek();
    if (c === undefined) this.fail('Unterminated character class', start);
    if (c === '\\') {
      if (this.src[at + 1] === undefined) this.fail('Pattern ends with a backslash');
      return this.shortClass() ?? this.oneChar(true);
    }
    const m = /^\[:(\^?)([\w &.-]*)(?:[:=]([\w &./-]+))?:\]/.exec(this.src.slice(at));
    if (m) {
      this.pos += m[0].length;
      return this.property(m[3] === undefined ? null : m[2]!, m[3] ?? m[2]!, m[1] === '^', true, at);
    }
    if (this.v1 && c === '[') {
      this.algebra = true;
      this.pos++;
      const neg = this.eat('^');
      if (neg) this.turns++;
      const { leaves } = this;
      this.leaves = [];
      this.nested++;
      const inside = this.setOps(at, 0);
      this.nested--;
      this.leaves = neg ? leaves : [...leaves, ...this.leaves]; // a class turned round counts as one piece
      if (!this.eat(']')) this.fail('Unterminated character class', at);
      return neg ? this.invert(this.turned(inside, at)) : inside;
    }
    return this.wholeChar(this.takeChar(), at);
  }
}

