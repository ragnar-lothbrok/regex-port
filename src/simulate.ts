/**
 * A small backtracking matcher that follows the rules of each flavour. It is
 * used to find an input that shows a difference, and to preview Python and
 * PCRE2 matches in the browser. The tests compare it with the real engines.
 */
import { type Node, type Parsed, type SetItem, some } from './ast.ts';
import { captures, emptyPassUnset, groupBodies, halfBehind, len, nullable } from './analyse.ts';
import { itemMatches, variants } from './charset.ts';

/** Where a match or a group lies in the text, or null for a group that did not take part. */
export type Extent = [number, number] | null;
/** One match: the whole match first, then each group. Offsets are string indexes. */
export type Match = Extent[];

export class StepLimit extends Error {}
/** The pattern uses something the simulator does not know, such as recursion. */
export class NotSimulated extends Error {}

type Caps = readonly Extent[];
type K = (pos: number, caps: Caps) => Caps | null;

const WORD_ASCII = (cp: number) => (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || cp === 95 || (cp >= 97 && cp <= 122);

class Matcher {
  parsed: Parsed;
  text: number[] = [];
  /** Position in `text` to string index. */
  index: number[] = [];
  steps = 0;
  limit: number;
  end = 0;
  js: boolean;
  java: boolean;
  /** Python's regex module. */
  rx: boolean;
  groups: Map<number, Node>;

  constructor(parsed: Parsed, input: string, limit: number) {
    this.parsed = parsed;
    this.limit = limit;
    this.js = parsed.flavour === 'js';
    this.java = parsed.flavour === 'java';
    this.rx = parsed.flavour === 'pyregex';
    this.groups = groupBodies(parsed.node).set(0, parsed.node);
    if (parsed.unit === 'utf16') {
      for (let i = 0; i < input.length; i++) this.push(input.charCodeAt(i), i);
    } else {
      let i = 0;
      for (const c of input) {
        const cp = c.codePointAt(0)!;
        if (parsed.unit === 'byte') {
          const bytes = utf8(cp);
          bytes.forEach((b, k) => this.push(b, i + (k * c.length) / bytes.length));
        } else this.push(cp, i);
        i += c.length;
      }
    }
  }
  push(v: number, i: number): void {
    this.text.push(v);
    this.index.push(i);
  }

  tick(): void { if (++this.steps > this.limit) throw new StepLimit(); }

  units(cp: number): number[] {
    if (this.parsed.unit === 'byte') return utf8(cp);
    if (this.parsed.unit === 'utf16' && cp > 0xffff) return [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)];
    return [cp];
  }

  /** Does one text unit match this leaf? */
  one(n: Node, u: number): boolean {
    switch (n.t) {
      case 'char':
        return n.i === null ? u === n.cp : variants(n.cp, n.i).includes(u);
      case 'dot':
        return n.excl === 'none' || (u !== 10 && (n.excl === 'lf' || (u !== 13 && u !== 0x2028 && u !== 0x2029)));
      case 'set': {
        if (n.stray && u === 0x85) return true;
        const vs = n.i === null ? [u] : variants(u, n.i);
        const hit = (it: SetItem) => (it.t === 'range' || (this.js && it.t === 'prop') ? vs.some((v) => itemMatches(it, v)) : itemMatches(it, u));
        return n.items.some(hit) !== n.neg;
      }
      default:
        return false;
    }
  }

  word(pos: number, mode: Extract<Node, { t: 'wordb' }>['mode']): boolean {
    const u = this.text[pos];
    if (mode === 'java') {
      // An accent mark belongs to the word when a letter or digit comes before it, with nothing but marks between.
      const has = (at: number, re: RegExp) => this.text[at] !== undefined && re.test(String.fromCodePoint(this.text[at]!));
      if (u === undefined || WORD_ASCII(u)) return u !== undefined;
      if (!has(pos, /\p{Mn}/u)) return false;
      while (has(pos, /\p{Mn}/u)) pos--;
      return has(pos, /[\p{L}\p{Nd}]/u);
    }
    return u !== undefined && (mode === 'ascii' ? WORD_ASCII(u) : itemMatches({ t: 'esc', k: 'w', mode, neg: false }, u));
  }

  m(n: Node, pos: number, caps: Caps, back: boolean, k: K): Caps | null {
    this.tick();
    const { text } = this;
    switch (n.t) {
      case 'empty':
        return k(pos, caps);
      case 'never':
        return null;
      case 'char': {
        const us = this.units(n.cp);
        if (us.length > 1) {
          const at = back ? pos - us.length : pos;
          if (at < 0 || us.some((u, i) => text[at + i] !== u)) return null;
          return k(back ? at : pos + us.length, caps);
        }
      }
      // falls through
      case 'dot':
      case 'set': {
        const u = text[back ? pos - 1 : pos];
        return u !== undefined && this.one(n, u) ? k(back ? pos - 1 : pos + 1, caps) : null;
      }
      case 'assert':
        return this.assert(n.k, pos) ? k(pos, caps) : null;
      case 'wordb':
        return (this.word(pos - 1, n.mode) !== this.word(pos, n.mode)) !== n.neg ? k(pos, caps) : null;
      case 'group':
        return this.m(n.body, pos, caps, back, (p, c) => {
          const next = c.slice();
          next[this.real(n.n)] = back ? [p, pos] : [pos, p];
          return k(p, next);
        });
      case 'seq': {
        const order = back ? [...n.items].reverse() : n.items;
        const step = (i: number, p: number, c: Caps): Caps | null => (i === order.length ? k(p, c) : this.m(order[i]!, p, c, back, (q, d) => step(i + 1, q, d)));
        return step(0, pos, caps);
      }
      case 'alt':
        for (const a of n.items) {
          const r = this.m(a, pos, caps, back, k);
          if (r) return r;
        }
        return null;
      case 'atomic': {
        const hit = this.once(n.body, pos, caps, back);
        return hit && k(hit.pos, hit.caps);
      }
      case 'look': {
        const hit = n.ahead ? this.once(n.body, pos, caps, false) : this.behind(n.body, pos, caps);
        if (n.neg) return hit ? null : k(pos, caps);
        return hit && k(pos, hit.caps);
      }
      case 'backref': {
        const g = caps[this.real(n.n)];
        if (!g) return this.js ? k(pos, caps) : null;
        const size = g[1] - g[0];
        const at = back ? pos - size : pos;
        if (at < 0 || at + size > text.length) return null;
        for (let i = 0; i < size; i++) {
          const a = text[g[0] + i]!;
          const b = text[at + i]!;
          if (a !== b && !(n.i && variants(a, n.i).includes(b))) return null;
        }
        return k(back ? at : pos + size, caps);
      }
      case 'cond':
        return this.m(caps[this.real(n.n)] ? n.yes : n.no, pos, caps, back, k);
      case 'quant':
        return this.quant(n, pos, caps, back, k);
      case 'call': // groups set during the call get their old text back
        return this.m(this.calledGroup(n.n), pos, caps, back, (p) => k(p, caps));
      case 'keep': {
        const next = caps.slice();
        next[0] = [pos, pos];
        return k(pos, next);
      }
      case 'grapheme': {
        if (back) throw new NotSimulated('The simulator does not know \\X in a lookbehind.');
        const size = this.graphemeAt(pos);
        return size ? k(pos + size, caps) : null;
      }
      case 'verb':
        throw new NotSimulated('The simulator does not know control verbs.');
    }
  }

  /** In the regex module groups with the same name are one group. */
  real(n: number): number { return this.parsed.oneGroup?.get(n) ?? n; }

  /** A call to a group sets that group as well, as the text inside it may refer to it. */
  calledGroup(n: number): Node {
    const body = this.groups.get(n)!;
    return n === 0 ? body : { t: 'group', n, name: null, body };
  }

  graphemeAt(pos: number): number {
    if (pos >= this.text.length) return 0;
    if (this.rx) {
      // The next place where a character of the whole text ends, even when this one began before `pos`.
      const all = String.fromCodePoint(...this.text);
      let at = 0;
      for (const { segment } of new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(all)) if ((at += [...segment].length) > pos) return at - pos;
    }
    const rest = String.fromCodePoint(...this.text.slice(pos, pos + 200));
    const [first] = new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(rest);
    // PCRE2 ends the character after one or two flag letters, whatever follows.
    const letters = this.parsed.flavour === 'pcre2' ? /^\p{RI}{1,2}/u.exec(rest) : null;
    return letters ? [...letters[0]].length : [...first!.segment].length;
  }

  once(n: Node, pos: number, caps: Caps, back: boolean): { pos: number; caps: Caps } | null {
    let end = pos;
    const r = this.m(n, pos, caps, back, (p, c) => {
      end = p;
      return c;
    });
    return r && { pos: end, caps: r };
  }

  behind(n: Node, pos: number, caps: Caps): { pos: number; caps: Caps } | null {
    if (this.js || this.rx) return this.once(n, pos, caps, true);
    const { min, max } = len(n);
    for (let s = pos - min; s >= 0 && s >= pos - max; s--) {
      const r = this.m(n, s, caps, false, (p, c) => (p === pos ? c : null));
      if (r) return { pos, caps: r };
    }
    return null;
  }

  assert(k: Extract<Node, { t: 'assert' }>['k'], p: number): boolean {
    const { text } = this;
    const n = text.length;
    const jsEnd = (u: number | undefined) => u === 10 || u === 13 || u === 0x2028 || u === 0x2029;
    switch (k) {
      case 'search': return true;
      case 'bos': return p === 0;
      case 'eos': return p === n;
      case 'eosnl': return p === n || (p === n - 1 && text[p] === 10);
      case 'bolLf': return p === 0 || text[p - 1] === 10;
      case 'bolPcre': return p === 0 || (text[p - 1] === 10 && p < n);
      case 'bolJs': return p === 0 || jsEnd(text[p - 1]);
      case 'eolLf': return p === n || text[p] === 10;
      case 'eolJs': return p === n || jsEnd(text[p]);
    }
  }

  quant(n: Extract<Node, { t: 'quant' }>, pos: number, caps: Caps, back: boolean, k: K): Caps | null {
    const { min, max, kind, body } = n;
    if (kind === 'possessive') {
      const hit = this.once({ ...n, kind: 'greedy', records: true } as Node, pos, caps, back);
      return hit && k(hit.pos, hit.caps);
    }
    const step = back ? -1 : 1;
    if ((body.t === 'char' && this.units(body.cp).length === 1) || body.t === 'dot' || body.t === 'set') {
      const hit = (p: number) => {
        this.tick();
        const u = this.text[back ? p - 1 : p];
        return u !== undefined && this.one(body, u);
      };
      let c = 0;
      let p = pos;
      const cap = kind === 'lazy' ? min : max;
      while (c < cap && hit(p)) {
        p += step;
        c++;
      }
      if (c < min) return null;
      if (kind === 'greedy') {
        for (; c >= min; c--, p -= step) {
          const r = k(p, caps);
          if (r) return r;
        }
        return null;
      }
      for (;;) {
        const r = k(p, caps);
        if (r || c >= max || !hit(p)) return r;
        p += step;
        c++;
      }
    }
    const unset = this.java && !('records' in n) && emptyPassUnset(n, true); // a possessive repeat does record the pass
    const inside = captures(body);
    const python = this.parsed.flavour === 'python' || this.rx;
    /**
     * `block` stops endless loops over empty matches. Python: where the last
     * optional pass started. PCRE2: where an unlimited loop just matched nothing.
     */
    const pass = (count: number, p: number, c: Caps, block: number): Caps | null => {
      this.tick();
      const more = (): Caps | null => {
        if (count >= max || (count >= min && block === p)) return null;
        let start = c;
        if (this.js && inside.length) {
          const cleared = c.slice();
          for (const g of inside) cleared[g] = null;
          start = cleared;
        }
        return this.m(body, p, start, back, (q, d) => {
          if (this.js && count >= min && q === p) return null;
          if (this.java && q === p) return k(q, unset && count >= min && body.t === 'group' ? d.map((x, g) => (g === body.n ? c[g]! : x)) : d); // leaves the loop, even when more passes are required
          return pass(count + 1, q, d, python ? (count >= min ? p : -1) : !this.js && max === Infinity && q === p ? p : -1);
        });
      };
      if (count < min) return more();
      return kind === 'greedy' ? (more() ?? k(p, c)) : (k(p, c) ?? more());
    };
    return pass(0, pos, caps, -1);
  }

  at(pos: number, notEmpty: boolean): Caps | null {
    const start: Extent[] = Array.from({ length: this.parsed.groupCount + 1 }, () => null);
    return this.m(this.parsed.node, pos, start, false, (p, c) => {
      const from = c[0]?.[0] ?? pos; // moved by \K
      if (notEmpty && p === from && from === pos) return null;
      const out = c.slice();
      out[0] = [from, p];
      return out;
    });
  }

  all(firstOnly: boolean): Match[] {
    const out: Match[] = [];
    const n = this.text.length;
    let pos = 0;
    let retry = false;
    while (pos <= n) {
      let hit = this.at(pos, retry);
      if (!hit && retry) {
        if (this.rx && this.parsed.sticky) break; // here too
        retry = false;
        pos++;
        continue;
      }
      if (!hit && this.parsed.sticky) break;
      while (!hit && ++pos <= n) hit = this.at(pos, false);
      if (!hit) break;
      out.push(hit.map((s) => s && [this.index[s[0]]!, this.index[s[1]]!]));
      if (firstOnly) break;
      const [s, e] = hit[0]!;
      pos = e;
      const steps = this.js || this.java;
      retry = s === e && !steps;
      if (s === e && steps) {
        if (this.java && this.parsed.sticky) break; // \G stays where the last match ended
        pos++;
      }
    }
    return out;
  }
}

const utf8 = (cp: number): number[] => {
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 63)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)];
};

/** All matches of a parsed pattern. Throws StepLimit when the work gets too large, or NotSimulated. */
export const simulate = (parsed: Parsed, input: string, options: { limit?: number; firstOnly?: boolean } = {}): Match[] => {
  if (parsed.notes.some((n) => n.kind === 'cannot')) throw new NotSimulated('The simulator does not support this pattern.');
  if (parsed.notes.some((n) => n.code === 'property-case')) throw new NotSimulated('What a property matches here depends on how the regex module joins the parts of the pattern.');
  if (parsed.notes.some((n) => n.code === 'scoped-case')) throw new NotSimulated('The regex module can miss matches here, because only part of the pattern ignores case.');
  if (parsed.notes.some((n) => n.code === 'opposite-items')) throw new NotSimulated('Versions of the regex module do not agree on a class with an item and its opposite.');
  if (parsed.notes.some((n) => n.code === 'full-case')) throw new NotSimulated('The simulator compares one character with one, and this pattern uses full case folding.');
  if (some(parsed.node, (n) => n.t === 'keep') && some(parsed.node, (n) => n.t === 'call')) throw new NotSimulated('The simulator does not know \\K together with a call.');
  if (parsed.flavour === 'java' && /[\ud800-\udbff]/.test(input) && halfBehind(parsed)) throw new NotSimulated('Java reads half of an emoji in this lookbehind. The simulator works in whole characters.');
  if (parsed.flavour === 'java' && /[\ud800-\udbff]/.test(input) && nullable(parsed.node)) throw new NotSimulated('This pattern can match nothing at all, and Java then looks in the middle of an emoji as well. The simulator works in whole characters.');
  const m = new Matcher(parsed, input, options.limit ?? 200_000);

  m.index.push(input.length);
  try {
    return m.all(options.firstOnly ?? false);
  } catch (e) {
    if (e instanceof RangeError) throw new StepLimit();
    throw e;
  }
};
