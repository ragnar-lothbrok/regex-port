/** Writes a pattern tree in the target flavour. */
import { type EscMode, type ExampleRequest, type Fold, type Node, type Note, type Parsed, type ParserNote, type Prop, type SetItem, type Span, type Target, children, eitherOr, seq, some, walk } from './ast.ts';
import { alwaysSet, astralSafe, canBacktrack, captures, emptyPassUnset, groupBodies, halfBehind, hasCapture, len, mayPreferEmpty, nullable, pcreLookbehindError, repeatsGroup, textKind } from './analyse.ts';
import { type Range, MAX_CP, closeOver, complement, escContents, firstDifference, inRanges, itemMatches, jsPropName, normalise, otherCases, propRegex, variants } from './charset.ts';
import { javaProp, pcreProp } from './props.ts';

/**
 * For the regex module. Version 2026.9 reads a negated set that holds an item and its opposite, such as [^\\d\\D],
 * as "any character", or fails on it. The same set without the ^ is right, so it is written as a lookahead.
 */
const splitOpposites = (text: string): string =>
  text.replace(/\\[^]|\[(\^?)((?:\\[^]|[^\]\\])*)\]/g, (all, neg: string | undefined, items: string | undefined) => {
    if (!neg) return all;
    const found = new Set(items!.match(/\\[dDwWsSpP]|\\[^]/g));
    if (found.has('\\d')) found.add('\\p'); // \d is \p{Nd}
    if (found.has('\\D')) found.add('\\P');
    return ['d', 'w', 's', 'p'].some((c) => found.has(`\\${c}`) && found.has(`\\${c.toUpperCase()}`)) ? `(?:(?![${items}])[\\x00-\\U0010FFFF])` : all;
  });

/** A choice of target flags to try. `wide` is JS u, Python Unicode mode (also for the regex module), or PCRE2 UTF+UCP. */
type Config = { target: Target; wide: boolean };

/** Whether the i flag has to be on or off for this piece, or null when it makes no difference. */
type Need = boolean | null;
type Out = { text: string; prec: 'atom' | 'quant' | 'seq' | 'alt'; need: Need };

export type Draft = ParserNote;

export type Generated = {
  pattern: string;
  flags: string;
  notes: Draft[];
  /** Source group number to target group number. Index 0 is the whole match. */
  groups: number[];
  names: Map<string, string>;
  sticky: boolean;
  /** Which flag choice was used, so that examples can use the same one. */
  wide: boolean;
};

/** Thrown when a flag choice cannot express the pattern at all. */
class WrongConfig extends Error {}

const NAMES: Record<Target, string> = { js: 'JavaScript', python: 'Python', pcre2: 'PCRE2', java: 'Java', pyregex: 'Python regex' };
export const flavourName = (f: Target): string => NAMES[f];

const ch = (cp: number) => String.fromCodePoint(cp);
const show = (cp: number) => (/[\p{L}\p{N}\p{P}\p{S}]/u.test(ch(cp)) ? `"${ch(cp)}" (U+${cp.toString(16).toUpperCase().padStart(4, '0')})` : `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);

export const literal = (cp: number, target: Target, inClass: boolean): string => {
  const c = ch(cp);
  if (cp === 10) return '\\n';
  if (cp === 13) return '\\r';
  if (cp === 9) return '\\t';
  if (cp === 12) return '\\f';
  if (cp >= 0x20 && cp < 0x7f) {
    if (inClass) return '\\]^-['.includes(c) || (target === 'js' && c === '/') || ((target === 'python' || target === 'pyregex') && '&~|'.includes(c)) || (target === 'java' && c === '&') ? `\\${c}` : c;
    return '\\^$.*+?()[]{}|'.includes(c) || (target === 'js' && c === '/') ? `\\${c}` : c;
  }
  if (cp < 0x80) return `\\x${cp.toString(16).toUpperCase().padStart(2, '0')}`;
  if (/^[\p{L}\p{N}\p{P}\p{S}]$/u.test(c)) return c;
  const hex = cp.toString(16).toUpperCase();
  if (target === 'pcre2' || target === 'java') return `\\x{${hex}}`;
  if (cp <= 0xffff) return `\\u${hex.padStart(4, '0')}`;
  return target === 'js' ? `\\u{${hex}}` : `\\U${hex.padStart(8, '0')}`;
};

const WORD_TEXT = 'A-Za-z0-9_';

class Generator {
  parsed: Parsed;
  cfg: Config;
  target: Target;
  base = false;
  /** The tree as it was parsed, before calls were written out. */
  source: Node;
  notes = new Map<string, Draft>();
  groupMap: number[] = [0];
  /** The numbers from the first pass, for a reference that stands to the left of its group in a lookbehind. */
  firstMap: number[] = [0];
  outGroups = 0;
  names = new Map<string, string>();
  dots = new Set<string>();
  usesMultiline = false;
  usesModifiers = false;
  helperAt: number[] = [];
  bodies = new Map<number, Node>();
  crossJs: boolean;

  constructor(parsed: Parsed, cfg: Config) {
    this.cfg = cfg;
    this.target = cfg.target;
    this.source = parsed.node;
    this.parsed = parsed; // needed while the calls are written out
    this.parsed = parsed = this.writeOutCalls(parsed);
    this.crossJs = (parsed.flavour === 'js') !== (cfg.target === 'js');
    walk(parsed.node, (n) => {
      if (n.t === 'dot') this.dots.add(n.excl);
      if (n.t === 'assert' && (n.k === 'bolLf' || n.k === 'eolLf' || n.k === 'bolPcre')) this.usesMultiline = true;
    });
    this.bodies = groupBodies(parsed.node);
    if (cfg.target === 'js') this.usesMultiline = false;
    if (cfg.target === 'java' && !cfg.wide) throw new WrongConfig(); // Java is written one way only
    if (cfg.target === 'python' && !cfg.wide && some(parsed.node, (n) => (n.t === 'set' && n.items.some((x) => x.t === 'esc' && 'dw'.includes(x.k) && x.mode !== 'ascii')) || (n.t === 'wordb' && n.mode !== 'ascii'))) throw new WrongConfig();
    // In ASCII mode the regex module limits \\p{...} to ASCII as well, and it has no scoped (?u:...) to get out of it.
    if (cfg.target === 'pyregex' && !cfg.wide && some(parsed.node, (n) => (n.t === 'set' && n.items.some((x) => x.t === 'prop' || (x.t === 'esc' && 'dw'.includes(x.k) && !['ascii', 'jsiu'].includes(x.mode)))) || (n.t === 'wordb' && !['ascii', 'jsiu'].includes(n.mode)))) throw new WrongConfig();
    if (cfg.target === 'js' && !cfg.wide && (this.dots.size || nullable(parsed.node))) throw new WrongConfig();
  }

  get js() { return this.target === 'js'; }
  get py() { return this.target === 'python'; }
  get fromRx() { return this.src === 'pyregex'; }
  /** Python's third-party regex module. Its syntax is that of re with additions; its lists and lookbehinds are its own. */
  get rx() { return this.target === 'pyregex'; }
  /** Targets whose own case rules fit no source, so letters are written out where they differ. */
  get lists() { return this.java || this.rx; }
  get pcre() { return this.target === 'pcre2'; }
  get java() { return this.target === 'java'; }
  /** After an empty match these engines move on one step; Python and PCRE2 first look for a longer match at the same place. */
  get steps() { return this.js || this.java; }
  get src() { return this.parsed.flavour; }
  get fold(): Fold {
    if (this.js) return this.cfg.wide ? 'uni' : 'js';
    if (this.py) return this.cfg.wide ? 'py' : 'ascii';
    if (this.rx) return this.cfg.wide ? 'pyregex' : 'ascii';
    // Java folds only ASCII letters unless UNICODE_CASE is set, and that flag follows rules of its own.
    return this.java ? 'ascii' : 'uni';
  }

  /** The piece of the source pattern being written right now. */
  where: Span | undefined;

  note(kind: Note['kind'], code: string, message: string, ask?: ExampleRequest): void {
    let d = this.notes.get(code);
    if (!d) this.notes.set(code, (d = { kind, code, message, ...(ask ? { ask } : {}) }));
    const w = this.where;
    if (!w) return;
    d.spans ??= [];
    if (d.spans.length < 50 && !d.spans.some((s) => s[0] === w[0] && s[1] === w[1])) d.spans.push(w);
  }
  safe(code: string, message: string): void { this.note('safe', code, message); }

  run(): Generated {
    // Two passes: the first finds out whether the i flag should be on by default.
    let on = 0;
    let off = 0;
    this.count = (n) => (n ? on++ : off++);
    this.gen(this.parsed.node, false, new Set());
    this.count = null;
    this.firstMap = this.groupMap;
    // Inline modifiers are new in JavaScript, so mixed patterns spell out both cases instead.
    // The regex module (2.5 and 2026.9) can miss a match when part of a choice is in (?i:...), as in (?i:s)|[^A-Za-z]/ on "İ/".
    const choice = (n: Node) => n.t === 'alt' || n.t === 'cond' || (n.t === 'quant' && n.min === 0);
    this.spell = on > 0 && off > 0 && (this.js || (this.rx && some(this.parsed.node, choice)));
    this.base = on > 0 && !this.spell && on >= off;
    this.notes.clear();
    this.groupMap = [0];
    this.outGroups = 0;
    this.helperAt = [];
    this.usesModifiers = false;
    for (const d of this.early) {
      const known = this.notes.get(d.code);
      if (known) known.spans?.push(...(d.spans ?? []));
      else this.notes.set(d.code, { ...d, ...(d.spans ? { spans: [...d.spans] } : {}) });
    }
    this.names = new Map(); // so that a renamed group is reported in this pass too
    this.astralBehind = false;
    const top = this.gen(this.parsed.node, false, new Set());
    let text = this.settle(top).text;

    if (this.js && this.usesModifiers)
      this.safe('needs-version', 'Inline modifiers such as (?i:...) need a JavaScript engine with ES2025 support, for example Node 23 or newer.');
    this.wholePattern();
    if (this.helperAt.length) {
      const shifted = this.groupMap.some((to, from) => to !== from && from <= this.parsed.groupCount);
      this.note(
        shifted ? 'differs' : 'safe',
        'extra-groups',
        shifted
          ? `JavaScript has no atomic groups, so each one was written as a lookahead plus a backreference. That adds capture groups and moves the numbers: ${this.groupMap.flatMap((to, from) => (to !== from && from <= this.parsed.groupCount ? [`group ${from} is now ${to}`] : [])).join(', ')}.`
          : 'JavaScript has no atomic groups, so they were written as a lookahead plus a backreference. This adds an extra capture group at the end; your own group numbers stay the same.',
        shifted ? { pattern: '(?>a+)(b)', flags: this.src === 'pcre2' ? 'u' : '', input: 'aab' } : undefined,
      );
    }
    let flags = this.base ? 'i' : '';
    if (this.usesMultiline) flags += 'm';
    if (this.dots.has('none') && (!this.dots.has('lf') || this.js) && !(this.js && this.dots.size > 1)) flags += 's';
    if (this.js) {
      if (this.cfg.wide) flags += 'u';
      if (this.parsed.sticky) flags += 'y';
    } else if (this.py || this.rx) {
      if (!this.cfg.wide) flags += 'a';
      // With re.ASCII, Python does not find a match when the pattern starts with (?u:\d): it looks for an ASCII digit first.
      if (this.py && !this.cfg.wide && /^(\((\?P<\w+>|\?:)?)*\(\?u:/.test(text)) throw new WrongConfig();
      if (this.rx) text = splitOpposites(text);
      if (this.rx && this.parsed.sticky) {
        this.safe('sticky', `The regex module has no sticky flag. \\G at the start pins every match to the place where the search starts, which is the same thing.`);
        if (this.src !== 'java' && nullable(this.parsed.node))
          this.note('differs', 'sticky-empty', `Only when you look for all matches: after an empty match, ${NAMES[this.src]} moves on one character and tries again, while a pattern that starts with \\G stops there. The first match is not affected.`, { pattern: 'a?', flags: this.src === 'js' ? 'uy' : 'uA', input: 'b' });
        text = `\\G${top.prec === 'alt' ? `(?:${text})` : text}`;
      }
    } else if (this.java) {
      if (some(this.parsed.node, (n) => (n.t === 'dot' && n.excl === 'lf') || (n.t === 'assert' && ['eosnl', 'bolLf', 'bolPcre', 'eolLf'].includes(n.k)))) {
        flags += 'd';
        this.safe('unix-lines', 'Java treats \\r, U+0085, U+2028 and U+2029 as line ends too. This pattern uses only \\n, which is what the UNIX_LINES flag (d) asks for.');
      }
      if (this.astralBehind || startsWithDot(this.parsed.node).dot) {
        this.safe('astral-marker', 'Java reads text in UTF-16 units unless the pattern itself contains a character outside the Basic Multilingual Plane. Without one, "." can match half of an emoji and a lookbehind can miscount. The character U+10000 followed by {0} matches nothing and was added at the end to make Java work in whole characters. In the Java string it is written as \\uD800\\uDC00{0}.');
        text = `${top.prec === 'alt' ? `(?:${text})` : text}\u{10000}{0}`;
      }
    } else {
      if (this.cfg.wide) flags += 'u';
      else text = `(*UTF)${text}`;
      if (some(this.parsed.node, (n) => n.t === 'call' || (n.t === 'atomic' && nullable(n.body)) || (n.t === 'quant' && n.kind === 'possessive' && n.min === 0 && !['char', 'set', 'dot'].includes(n.body.t)) || (!this.cfg.wide && n.t === 'set' && n.items.some((x) => x.t === 'esc' && 'hv'.includes(x.k)) && some(this.parsed.node, (x) => x.t === 'quant' && (x.max > 1 || x.min !== x.max))))) {
        this.safe('auto-possess', 'PCRE2 (seen in 10.49) can miss matches when an optional atomic or possessive group follows a repeat, when a pattern calls itself or one of its groups, or when \\h or \\v is repeated or follows a repeat without Unicode mode. (*NO_AUTO_POSSESS) switches off the optimisation that causes it.');
        text = `(*NO_AUTO_POSSESS)${text}`;
      }
      if (this.parsed.shared.size) flags += 'J';
      if (this.parsed.sticky) flags += 'A';
    }
    return { pattern: text, flags, notes: [...this.notes.values()].map((d) => (d.spans ? { ...d, spans: tidy(d.spans) } : d)), groups: this.groupMap, names: this.names, sticky: this.parsed.sticky, wide: this.cfg.wide };
  }

  astralBehind = false;
  count: ((n: boolean) => void) | null = null;
  spell = false;

  // --- the i flag ---

  settle(o: Out): Out {
    if (o.need === null || o.need === this.base) return o;
    if (this.js) this.usesModifiers = true;
    return { text: `(?${o.need ? '' : '-'}i:${o.text})`, prec: 'atom', need: this.base };
  }

  /** Give a list of pieces one common i setting, wrapping the odd ones out. */
  agree(outs: Out[], joinRuns: boolean): { outs: Out[]; need: Need } {
    const needs = new Set(outs.map((o) => o.need).filter((n) => n !== null));
    if (needs.size <= 1) return { outs, need: needs.size ? [...needs][0]! : null };
    if (!joinRuns) return { outs: outs.map((o) => this.settle(o)), need: this.base };
    const merged: Out[] = [];
    for (let i = 0; i < outs.length; ) {
      if (outs[i]!.need !== !this.base) {
        merged.push(outs[i++]!);
        continue;
      }
      let j = i + 1;
      let last = i;
      for (; j < outs.length && outs[j]!.need !== this.base; j++) if (outs[j]!.need !== null) last = j;
      const run = outs.slice(i, last + 1);
      merged.push(this.settle({ text: this.join(run), prec: 'seq', need: !this.base }));
      i = last + 1;
    }
    return { outs: merged, need: this.base };
  }

  join(outs: Out[]): string {
    let text = '';
    for (const o of outs) {
      const piece = o.prec === 'alt' ? `(?:${o.text})` : o.text;
      // Keep "\1" followed by a digit from reading as "\10".
      if (/\\\d+$/.test(text) && /^\d/.test(piece)) text += '(?:)';
      text += piece;
    }
    return text;
  }

  leaf(text: string, need: Need = null, prec: Out['prec'] = 'atom'): Out {
    if (need !== null) this.count?.(need);
    return { text, prec, need };
  }
  asAtom(o: Out): string { return o.prec === 'atom' ? o.text : `(?:${o.text})`; }

  // --- nodes ---

  /**
   * @param follow something after this node must consume a character
   * @param set groups that have certainly matched by now
   */
  gen(n: Node, follow: boolean, set: Set<number>): Out {
    const outer = this.where;
    const { nested, sealed } = this;
    if (n.span) this.where = n.span;
    if (n.t !== 'seq' && n.t !== 'alt' && n.t !== 'verb') this.nested = true;
    if (n.t === 'atomic' || (n.t === 'quant' && n.kind === 'possessive')) this.sealed = true;
    try {
      return this.write(n, follow, set);
    } finally {
      this.where = outer;
      this.nested = nested;
      this.sealed = sealed;
    }
  }

  /** Inside any group, and inside one that is never gone back into. */
  nested = false;
  sealed = false;

  write(n: Node, follow: boolean, set: Set<number>): Out {
    switch (n.t) {
      case 'empty': return this.leaf('', null, 'seq');
      case 'never':
        if (this.src === 'js') this.safe('empty-class', '[] never matches in JavaScript but is a syntax error or something else elsewhere. It was written as (?!), which also never matches.');
        return this.leaf('(?!)');
      case 'char': return this.char(n.cp, n.i);
      case 'set': return this.set(n.items, n.neg, n.i);
      case 'dot': return this.dot(n.excl);
      case 'assert': return this.assert(n.k, follow);
      case 'wordb': return this.wordb(n.neg, n.mode);
      case 'group': return this.group(n, follow, set);
      case 'atomic': return this.atomic(n.body, set);
      case 'look': return this.look(n, set);
      case 'quant': return this.quant(n, follow, set);
      case 'backref': return this.backref(n, set);
      case 'cond': return this.cond(n, follow, set);
      case 'call': // those another engine cannot run were replaced before this
        return this.leaf(n.n === 0 ? '(?R)' : `(?${n.n})`);
      case 'keep':
        if (!this.rx && !this.pcre) this.note('cannot', 'reset-start', `\\K moves the start of the match, and ${NAMES[this.target]} has nothing like it. Put a capture group around the part after it and read that group instead.`);
        else if (this.sealed) this.note('cannot', 'reset-start', 'The regex module can report a wrong start when \\K sits inside an atomic group or a possessive repeat. Move the \\K out of it.');
        return this.leaf('\\K', null, 'seq');
      case 'grapheme':
        if (!this.rx && !this.java && !this.pcre) this.note('cannot', 'grapheme', `\\X stands for one user-visible character, such as a letter with its accents or an emoji made of several parts. ${NAMES[this.target]} has nothing like it${this.py ? '; the regex module does' : ''}.`);
        else if ((this.rx || this.pcre || this.fromRx || (this.java && some(this.parsed.node, (x) => x.t === 'quant' && some(x, (y) => y.t === 'grapheme')))) && !(this.parsed.node.t === 'grapheme' || (this.parsed.node.t === 'quant' && this.parsed.node.body === n && this.parsed.node.min < 2)))
          this.note('differs', 'grapheme-start', `${NAMES[this.src]} and ${NAMES[this.target]} do not always agree when \\X starts in the middle of a user-visible character, for example after a "." that matched only the first part of an emoji. Text that is matched in whole characters is not affected.`, { pattern: this.rx || this.fromRx ? '\\X.' : '(\\X*).?+ ', flags: this.src === 'pcre2' ? 'u' : '', input: this.rx || this.fromRx ? '\u{1F469}\u200D\u{1F467}' : '\u{1F469}\u200D\u{1F467} a' });
        return this.leaf('\\X');
      case 'verb':
        if (!this.rx && !this.pcre) this.note('cannot', 'verb', `(*${n.k}) is a control verb that ${NAMES[this.target]} does not have.`);
        else if (this.nested) this.note('cannot', 'verb', `Inside a group, Python's regex module and PCRE2 do not agree on what (*${n.k}) gives up. Only one outside every group can be converted.`);
        else if (nullable(this.parsed.node)) this.note('differs', 'verb-empty', `Only when you look for all matches: after an empty match, the regex module stops at (*${n.k}), while PCRE2 goes on with the next character. The first match is not affected.`, { pattern: 'a*?(*PRUNE)', flags: this.src === 'pcre2' ? 'u' : '', input: 'ab' });
        return this.leaf(`(*${n.k})`, null, 'seq');
      case 'alt': {
        if (n.reset) return this.branchReset(n, follow, set);
        const { outs, need } = this.agree(n.items.map((x) => this.gen(x, follow, set)), false);
        if (this.rx) opposites(n.items).forEach((k) => (outs[k] = this.leaf(`(?=${outs[k]!.text})(?s:.)`, outs[k]!.need, 'seq')));
        return { text: outs.map((o) => o.text).join('|'), prec: 'alt', need };
      }
      case 'seq': {
        // In a lookbehind that is matched from right to left, the items on the right come first.
        const back = this.backward && (this.src === 'js' || this.fromRx);
        const seen = new Set(back ? [...set, ...alwaysSet(n)] : set);
        const raw = n.items.map((x, i) => {
          if (back) for (const g of captures(x)) if (!set.has(g)) seen.delete(g);
          if (x.t === 'wordb') this.beside = { before: n.items[i - 1], after: n.items[i + 1] };
          const o = this.gen(x, follow || n.items.slice(i + 1).some((y) => len(y).min > 0), seen);
          this.beside = null;
          if (!back) for (const g of alwaysSet(x)) seen.add(g);
          return o;
        });
        const { outs, need } = this.agree(raw, true);
        return { text: this.join(outs), prec: 'seq', need };
      }
    }
  }

  foldNote(differs: number, base: number, viaRef = false): void {
    const f = this.src === 'java' ? (this.srcFold === 'java' ? 'iu' : 'i') : this.src === 'js' && this.parsed.unit === 'codepoint' ? 'iu' : this.src === 'pcre2' && this.parsed.unit === 'codepoint' ? 'iu' : 'i';
    const inSource = variants(base, this.srcFold!).includes(differs);
    this.note(
      'differs',
      'case-folding',
      `With the i flag, ${NAMES[this.src]} ${inSource ? 'matches' : 'does not match'} ${show(differs)} for ${show(base)}, and ${NAMES[this.target]} ${inSource ? 'does not' : 'does'}. Ordinary ASCII text is not affected.`,
      { pattern: viaRef ? `(${ch(base)})\\1` : ch(base), flags: this.srcAscii ? `${f}a` : f, input: viaRef ? ch(base) + ch(differs) : ch(differs) },
    );
  }
  srcFold: Fold | null = null;
  get srcAscii(): boolean { return (this.src === 'python' || this.src === 'pyregex') && this.srcFold === 'ascii'; }

  char(cp: number, i: Fold | null): Out {
    if (this.js && !this.cfg.wide && cp > 0xffff) throw new WrongConfig();
    const text = literal(cp, this.target, false);
    const want: readonly number[] = i ? variants(cp, i) : [cp];
    const same = (have: readonly number[]) => have.length === want.length && want.every((c) => have.includes(c));
    if (this.spell && want.length > 1) {
      this.spelledOut();
      return this.leaf(this.cls(this.ranges(want.map((c) => [c, c]))), false);
    }
    const on = variants(cp, this.fold);
    const okOff = same([cp]);
    const okOn = same(on);
    if (okOff || okOn) return this.leaf(text, okOff && okOn ? null : okOn);
    if (this.lists) {
      this.spelledOut();
      return this.leaf(this.cls(this.ranges(want.map((c) => [c, c]))), false);
    }
    this.srcFold = i;
    const diff = [...on, ...want].find((c) => on.includes(c) !== want.includes(c))!;
    this.foldNote(diff, cp);
    return this.leaf(text, true);
  }

  spelledOut(): void {
    this.safe('spelled-out-case', this.js ? 'Only part of this pattern ignores case. Inline modifiers like (?i:...) are new in JavaScript, so both cases were written out instead.' : this.java ? 'Java ignores case for ASCII letters only unless UNICODE_CASE is set, and that flag follows different rules. The letters that count as the same here were written out.' : 'The regex module has its own list of letters that count as the same when case is ignored (for example "i" and "İ"). The letters that count as the same here were written out.');
  }

  // --- character sets ---

  /** How the target writes this shorthand natively, or null. */
  nativeEsc(it: Extract<SetItem, { t: 'esc' }>, iOn: boolean): string | null {
    const letter = it.neg ? it.k.toUpperCase() : it.k;
    const m: EscMode = it.mode;
    let ok = false;
    if (this.js) {
      if (it.k === 'd') {
        if (m !== 'ascii') return this.cfg.wide ? `\\${it.neg ? 'P' : 'p'}{Nd}` : null;
        ok = true;
      } else if (it.k === 'w') ok = this.cfg.wide && iOn ? m === 'jsiu' : m === 'ascii';
      else ok = it.k === 's' && m === 'js';
    } else if (this.py) ok = 'dws'.includes(it.k) && (this.cfg.wide ? m === 'uni' || m === 'py' : m === 'ascii');
    else if (this.rx) ok = this.cfg.wide ? it.k === 'd' && m !== 'ascii' : 'dws'.includes(it.k) && m === 'ascii';
    else if (this.java) ok = it.k === 'h' || it.k === 'v' || m === 'ascii';
    else ok = it.k === 'h' || it.k === 'v' || (this.cfg.wide ? m === 'uni' || m === 'pcre' : m === 'ascii');
    return ok ? `\\${letter}` : null;
  }

  /** A positive class. PCRE2 reads [.x.], [=x=] and [:x:] as POSIX syntax, so the first character is escaped. */
  cls(body: string): string { return `[${this.pcre && /^[.:=]/.test(body) ? '\\' : ''}${body}]`; }

  ranges(rs: Range[]): string {
    const n = normalise(rs);
    if (n.length === 4 && firstDifference(n, escContents('w', 'ascii').ranges) === null) return WORD_TEXT;
    if (this.js && !this.cfg.wide && n.some(([, hi]) => hi > 0xffff)) throw new WrongConfig();
    return n.map(([lo, hi]) => literal(lo, this.target, true) + (hi === lo ? '' : (hi > lo + 1 ? '-' : '') + literal(hi, this.target, true))).join('');
  }

  explainEsc(it: Extract<SetItem, { t: 'esc' }>): void {
    const to = NAMES[this.target];
    const from = NAMES[this.src];
    if (it.k === 'd')
      this.safe('digit', it.mode === 'ascii' ? `\\d in ${to} can match digits from other scripts, such as "٣". In this pattern it means 0-9 only, so it was kept to that.` : `\\d in this pattern matches digits from every script, such as "٣". ${to}'s own \\d would match only 0-9, so it was widened.`);
    else if (it.k === 'w')
      this.safe('word', `\\w and \\b use a different list of letters in ${from} and ${to}. The list from ${from} was written out.`);
    else if (it.k === 's')
      this.safe('space', `\\s covers a slightly different list of characters in ${from} and ${to} (for example U+FEFF, U+0085 and U+001C). The list from ${from} was written out.`);
    else this.safe('pcre-space', `\\${it.k} is PCRE2 shorthand for ${it.k === 'h' ? 'horizontal' : 'vertical'} white space. The characters were listed.`);
  }

  set(items: SetItem[], neg: boolean, i: Fold | null): Out {
    if (this.js && !this.cfg.wide && (neg || items.some((x) => x.t !== 'range' && x.neg))) throw new WrongConfig();

    // Python can switch a lone shorthand to the other mode with (?a:\w) or (?u:\w).
    if (this.py && items.length === 1 && items[0]!.t === 'esc' && 'dws'.includes(items[0]!.k)) {
      const it = items[0]!;
      const letter = it.neg !== neg ? it.k.toUpperCase() : it.k;
      if (this.nativeEsc(it, false)) return this.leaf(`\\${letter}`);
      // Not for \W, \D and \S: Python can miss a match when the pattern starts with (?a:\W).
      if (it.mode === 'ascii' && letter === it.k) {
        this.explainEsc(it);
        return this.leaf(`(?a:\\${letter})`);
      }
      if (it.mode === 'uni' || it.mode === 'py') return this.leaf(`(?u:\\${letter})`);
    }

    const lits: Range[] = [];
    const raw: Range[] = [];
    const fixed: SetItem[] = [];
    const inline: string[] = [];
    const apart: string[] = [];
    const escs: Extract<SetItem, { t: 'esc' }>[] = [];
    const prop = (gc: string, no: boolean) => `\\${no ? 'P' : 'p'}{${this.java && gc === 'Alphabetic' ? 'Is' : ''}${gc}}`;
    for (const it of items) {
      if (it.t === 'range') lits.push([it.lo, it.hi]);
      else if (it.t === 'ranges') raw.push(...(it.neg ? complement(it.ranges) : it.ranges));
      else if (it.t === 'esc') escs.push(it);
      else if (this.py) {
        if (it.prop.kind === 'gc' && it.prop.value === 'Nd') escs.push({ t: 'esc', k: 'd', mode: 'uni', neg: it.neg });
        else {
          const name = jsPropName(it.prop);
          const rs = propList(it.prop);
          const long = rs && rs.length > 40;
          if (!rs) this.note('cannot', 'property', `Python's re has no \\p{...}, and this tool does not know \\p{${name}}. The third-party regex module may: convert to pyregex instead.`);
          else if (it.prop.kind === 'gc' && it.prop.value === 'L') {
            // \w is exactly letters, numbers and "_", so letters are what is left of it.
            const numbers = this.ranges(otherNumbers());
            this.safe('property-letters', `Python's re has no \\p{L}. Its \\w is letters, numbers and "_", so the letters were written as \\w without the rest. If numbers such as "²" and "Ⅷ" cannot turn up in your text, [^\\W\\d_] is enough.`);
            if (it.neg) inline.push(`\\W\\d_${numbers}`);
            else apart.push(`[^\\W\\d_${numbers}]`);
            if (!this.cfg.wide) throw new WrongConfig(); // \w has to be the full list
          } else {
            const number = it.prop.kind === 'gc' && it.prop.value === 'N' && !it.neg;
            if (number) escs.push({ t: 'esc', k: 'd', mode: 'uni', neg: false }); // \d is the larger part of them
            const listed = number ? otherNumbers() : it.neg ? complement(rs) : rs;
            const unicode = (globalThis as { process?: { versions?: { unicode?: string } } }).process?.versions?.unicode ?? 'data from your browser';
            if (long) this.safe('property-long', `Python's re has no \\p{...}, so the characters of \\p{${name}} were written out (Unicode ${unicode}). That is a long list. The third-party regex module knows the property itself: convert to pyregex for a short pattern.`);
            else this.safe('property-expanded', `Python's re has no \\p{...}. \\p{${name}} is a short list, so its characters were written out (Unicode ${unicode}).`);
            raw.push(...listed);
          }
        }
      } else if (this.js) {
        if (!this.cfg.wide) throw new WrongConfig();
        if (!propRegex(it.prop)) this.note('cannot', 'property', `This JavaScript engine does not know \\p{${jsPropName(it.prop)}}.`);
        fixed.push(it);
        inline.push(prop(jsPropName(it.prop), it.neg));
      } else if (this.rx) {
        fixed.push(it);
        inline.push(prop(it.prop.kind === 'sc' || it.prop.kind === 'scx' ? `${it.prop.kind}=${it.prop.value}` : it.prop.value, it.neg));
      } else if (this.java) {
        const name = javaProp(it.prop);
        if (name === null) this.note('cannot', 'property', `Java has no property named ${jsPropName(it.prop)}.`);
        else if (/Emoji|Pictographic/.test(name)) this.safe('needs-version', `\\p{${name}} needs Java 21 or newer.`);
        fixed.push(it);
        inline.push(prop(name ?? 'L', it.neg));
      } else {
        const name = pcreProp(it.prop);
        if (name === null) this.note('cannot', 'property', `PCRE2 has no property named ${jsPropName(it.prop)}.`);
        fixed.push(it);
        inline.push(prop(name ?? 'Any', it.neg));
      }
    }

    type Plan = { inline: string[]; apart: string[]; raw: Range[]; fixed: SetItem[]; expanded: Extract<SetItem, { t: 'esc' }>[] };
    const plan = (iOn: boolean): Plan => {
      const p: Plan = { inline: [], apart: [...apart], raw: [...raw], fixed: [...fixed], expanded: [] };
      for (const it of escs) {
        const native = this.nativeEsc(it, iOn);
        if (native) {
          p.inline.push(native);
          p.fixed.push(it);
          continue;
        }
        p.expanded.push(it);
        const { ranges, gcs } = escContents(it.k, it.mode);
        if (gcs.length === 0) p.raw.push(...(it.neg ? complement(ranges) : ranges));
        else if (this.py) {
          // Unicode shorthand in an ASCII-mode pattern, or PCRE2's wider \w.
          if (it.mode === 'pcre' || it.mode === 'pyregex')
            this.note('differs', 'word-marks', `${it.mode === 'pcre' ? 'With u, \\w in PCRE2' : '\\w in the regex module'} also matches combining marks and all connector punctuation. Python's \\w does not${it.mode === 'pcre' ? '' : ', and matches numbers such as "²" that the module leaves out'}, and re has no way to ask for the other list.`, { pattern: '\\w', flags: it.mode === 'pcre' ? 'u' : '', input: '\u0301' });
          p.apart.push(`${this.cfg.wide ? '' : '(?u:'}\\${it.neg ? it.k.toUpperCase() : it.k}${this.cfg.wide ? '' : ')'}`);
        } else {
          if (this.js && !this.cfg.wide) throw new WrongConfig();
          const body = gcs.map((g) => prop(g, false)).join('') + this.ranges(ranges);
          if (it.neg) p.apart.push(`[^${body}]`);
          else {
            p.inline.push(body);
            p.fixed.push(it);
          }
        }
      }
      return p;
    };

    const wantLits = i ? closeOver(lits, i) : normalise(lits);
    const covered = (p: Plan, cp: number) => p.fixed.some((it) => itemMatches(it, cp));
    const casedProp = items.some((it) => it.t === 'prop' && (it.prop.kind === 'bin' || ['Lu', 'Ll', 'Lt', 'LC'].includes(it.prop.value)));
    // Under the i flag JavaScript and the regex module let a property match the other cases of its characters, or leave them out.
    const propCase = this.js || this.rx // the regex module may join alternatives into one class, so a lone property counts as well
      ? items.flatMap((it) => (it.t !== 'prop' ? [] : otherCases(it.prop, this.js && it.neg, this.js ? 'uni' : 'pyregex').flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, k) => lo + k)).filter((c) => (this.rx && it.neg) || !(inRanges(raw, c) || inRanges(wantLits, c) || items.some((x) => x.t === 'prop' && itemMatches(x, c))))))
      : [];
    const mismatch = (p: Plan, iOn: boolean): number | null => {
      if (iOn && propCase.length) return propCase[0]!;
      if (iOn && casedProp) return 0x41; // these properties change meaning under the i flag
      const have = iOn ? closeOver([...lits, ...p.raw], this.fold) : normalise([...lits, ...p.raw]);
      const want = normalise([...wantLits, ...p.raw]);
      const d = firstDifference(have, want);
      if (d === null || !covered(p, d)) return d;
      // Rare: skip over differences that another member of the class already covers.
      const only = (a: Range[], b: Range[]) => a.flatMap(([lo, hi]) => (hi - lo < 512 ? Array.from({ length: hi - lo + 1 }, (_, k) => lo + k) : [])).filter((c) => !b.some(([x, y]) => c >= x && c <= y));
      return [...only(have, want), ...only(want, have)].find((c) => !covered(p, c)) ?? null;
    };

    const offPlan = plan(false);
    const onPlan = plan(true);
    const okOff = mismatch(offPlan, false) === null;
    const bad = mismatch(onPlan, true);
    let use = okOff ? offPlan : onPlan;
    let need: Need = okOff ? (bad === null && samePlan(offPlan, onPlan) ? null : false) : true;
    let members: string;
    const litText = (rs: SetItem[]) => rs.map((r) => (r.t === 'range' ? this.ranges([[r.lo, r.hi]]) : '')).join('');
    if (!okOff && (bad !== null || this.spell)) {
      if (this.spell || this.lists || propCase.length || offPlan.raw.length || escs.length) {
        if (this.lists) this.spelledOut();
        use = offPlan;
        need = false;
        members = this.ranges(wantLits);
      } else {
        this.srcFold = i;
        const from = lits.flatMap(([lo, hi]) => (hi - lo < 1000 ? Array.from({ length: hi - lo + 1 }, (_, k) => lo + k) : []));
        const base = from.find((c) => variants(c, i!).includes(bad!) !== variants(c, this.fold).includes(bad!)) ?? lits[0]![0];
        this.foldNote(bad!, base);
        members = litText(items);
      }
    } else members = litText(items);
    for (const it of use.expanded) this.explainEsc(it);

    const rawText = use.raw.length ? this.ranges(use.raw) : '';
    const body = members + use.inline.join('') + inline.join('') + rawText;
    if (use.apart.length === 0) {
      const single = members === '' && rawText === '' && use.inline.length + inline.length === 1 ? (use.inline[0] ?? inline[0]!) : null;
      if (single && /^\\([dDwWsShHvV]|[pP]\{[^}]*\})$/.test(single)) return this.leaf(neg ? flipCase(single) : single, need);
      return this.leaf(neg ? `[^${body}]` : this.cls(body), need);
    }
    const parts = [...(body ? [this.cls(body)] : []), ...use.apart];
    if (!neg) return this.leaf(parts.length === 1 ? parts[0]! : `(?:${parts.join('|')})`, need);
    if (parts.length === 1 && parts[0]!.startsWith('[^')) return this.leaf(this.cls(parts[0]!.slice(2, -1)), need);
    return this.leaf(`(?:(?!${parts.join('|')})[\\s\\S])`, need);
  }

  dot(excl: 'none' | 'lf' | 'js'): Out {
    if (this.js && !this.cfg.wide) throw new WrongConfig();
    if (excl === 'none') {
      if (this.js ? this.dots.size === 1 : !this.dots.has('lf')) return this.leaf('.');
      return this.leaf(this.js ? '[\\s\\S]' : '(?s:.)');
    }
    if (this.js) {
      this.safe('dot-newline', 'Without the s flag, "." in JavaScript stops at \\n, \\r, U+2028 and U+2029. In this pattern it stops only at \\n, so it was written as [^\\n].');
      return this.leaf('[^\\n]');
    }
    if (excl === 'js') {
      this.safe('dot-newline', this.java ? '"." in JavaScript stops at \\n, \\r, U+2028 and U+2029. Java has a different list (it adds U+0085), so the four were written out.' : `"." in ${NAMES[this.target]} stops only at \\n. In JavaScript it also stops at \\r, U+2028 and U+2029, so those were listed.`);
      return this.leaf(`[^\\n\\r${literal(0x2028, this.target, true)}${literal(0x2029, this.target, true)}]`);
    }
    return this.leaf('.');
  }

  // --- calls to a group ---

  /** Engines without calls get the text of the group in place of the call, as long as it does not contain itself. */
  writeOutCalls(parsed: Parsed): Parsed {
    if (!some(parsed.node, (n) => n.t === 'call') || parsed.notes.some((n) => n.code === 'recursion-loop')) return parsed;
    const groups = groupBodies(parsed.node).set(0, parsed.node);
    const times = new Map<number, number>();
    walk(parsed.node, (n) => { if (n.t === 'group') times.set(n.n, (times.get(n.n) ?? 0) + 1); });
    const inBehind = new Set<number>();
    walk(parsed.node, (n) => { if (n.t === 'look' && !n.ahead) for (const g of captures(n.body)) inBehind.add(g); });
    const special = some(parsed.node, (n) => n.t === 'verb' || n.t === 'keep');
    let size = 0;
    const visit = (n: Node, inside: number[], behind: boolean): Node => {
      if (n.t === 'call') {
        // The regex module has calls of its own, but reads a lookbehind backwards and refuses a number that two groups share.
        if ((this.rx || this.pcre) && !behind && !inBehind.has(n.n) && !special && (times.get(n.n) ?? 1) === 1 && !(n.n === 0 && parsed.sticky)) return n;
        if (!inside.length) this.callAt = n.span;
        const problem = this.callProblem(n, groups.get(n.n)!, inside, special);
        if (problem) {
          this.early.push({ kind: 'cannot', code: 'recursion', message: problem, ...(n.span ? { spans: [n.span] } : {}) });
          return { t: 'empty' };
        }
        const copy = visit(uncaptured(groups.get(n.n)!), [...inside, n.n], behind);
        if (!this.rx && !this.pcre) this.early.push({ kind: 'safe', code: 'call-written-out', message: `${NAMES[this.target]} cannot call a group again, so the text of the group was repeated where it was called.`, ...(n.span ? { spans: [n.span] } : {}) });
        return { ...copy, ...(n.span ? { span: n.span } : {}) };
      }
      if (inside.length && ++size > 5000) {
        if (!this.early.some((d) => d.code === 'call-size')) this.early.push({ kind: 'cannot', code: 'call-size', message: 'Writing out the calls in this pattern would make it far too long.' });
        return { t: 'empty' };
      }
      switch (n.t) {
        case 'group':
        case 'atomic':
        case 'quant':
          return { ...n, body: visit(n.body, inside, behind) };
        case 'look':
          return { ...n, body: visit(n.body, inside, behind || !n.ahead) };
        case 'cond':
          return { ...n, yes: visit(n.yes, inside, behind), no: visit(n.no, inside, behind) };
        case 'seq':
        case 'alt':
          return { ...n, items: n.items.map((x) => visit(x, inside, behind)) };
        default:
          return n;
      }
    };
    return { ...parsed, node: visit(parsed.node, [], false) };
  }
  early: Draft[] = [];
  callAt: Span | undefined;

  callProblem(call: Extract<Node, { t: 'call' }>, body: Node, inside: number[], special: boolean): string | null {
    const T = NAMES[this.target];
    const { n } = call;
    const reaches = (from: number, seen: Set<number>): boolean => {
      let hit = false;
      walk(from === 0 ? this.source : groupBodies(this.source).get(from)!, (x) => {
        if (x.t !== 'call' || hit) return;
        if (x.n === n) hit = true;
        else if (!seen.has(x.n)) {
          seen.add(x.n);
          hit = reaches(x.n, seen);
        }
      });
      return hit;
    };
    if (n === 0 || reaches(n, new Set())) return `This pattern calls itself, which ${T} ${this.rx || this.pcre ? 'cannot do here' : this.fromRx ? 'cannot do' : 'cannot do. Python\'s regex module can: convert to pyregex instead'}.`;
    const own = new Set([n, ...captures(body)]);
    if (some(body, (x) => (x.t === 'backref' || x.t === 'cond') && own.has(x.n))) return `The called group refers to its own captures, so its text cannot simply be repeated for ${T}.`;
    // Called before the group it refers to is complete.
    const open = new Set<number>();
    walk(this.source, (x) => { if (x.t === 'group' && !(x.span && this.callAt && x.span[1] <= this.callAt[0])) open.add(x.n); });
    if (some(body, (x) => (x.t === 'backref' || x.t === 'cond') && open.has(x.n))) return `The called group refers to a group that is not complete where the call stands, so its text cannot be repeated for ${T}.`;
    return special ? `Calls together with \\K or a control verb cannot be converted for ${T}.` : null;
  }

  // --- anchors ---

  assert(k: Extract<Node, { t: 'assert' }>['k'], follow: boolean): Out {
    const T = NAMES[this.target];
    const m = this.usesMultiline;
    const jsEnds = `\\n\\r${literal(0x2028, this.target, true)}${literal(0x2029, this.target, true)}`;
    switch (k) {
      case 'search': return this.leaf('');
      case 'bos': return this.leaf(m ? '\\A' : '^');
      case 'eos':
        if (this.js) return this.leaf('$');
        this.safe('dollar-newline', `"$" in ${T} also matches just before a final newline. ${this.py || this.rx ? '\\Z' : '\\z'} matches only at the very end, which is what this pattern asks for.`);
        return this.leaf(this.py || this.rx ? '\\Z' : '\\z');
      case 'eosnl':
        if (this.js) {
          this.safe('dollar-newline', `"$" in ${NAMES[this.src]} also matches just before a final newline, so "cat$" finds "cat" in "cat\\n". JavaScript's $ does not, so it was written as (?=\\n?$).`);
          return this.leaf('(?=\\n?$)');
        }
        if (!m) return this.leaf('$');
        return this.leaf(this.py || this.rx ? '(?=\\n?\\Z)' : '\\Z');
      case 'bolLf':
      case 'bolPcre': {
        const strict = k === 'bolPcre' && !follow;
        if (strict && !this.pcre && !this.java) {
          this.safe('line-start-at-end', 'In PCRE2, multiline "^" does not match after a newline that ends the text. That was kept.');
          return this.js ? this.leaf('(?:^|(?<=\\n)(?=[\\s\\S]))') : this.leaf('(?:\\A|(?<=\\n)(?!\\Z))');
        }
        if (this.js) {
          this.safe('line-anchors', 'With the m flag, JavaScript also treats \\r, U+2028 and U+2029 as line ends. This pattern uses only \\n, so the anchors were written as lookarounds. If your text has only \\n line ends, plain ^ and $ with the m flag do the same.');
          return this.leaf('(?<=^|\\n)');
        }
        if ((this.pcre || this.java) && k === 'bolLf' && !follow) {
          this.safe('line-start-at-end', `In ${T}, multiline "^" does not match after a newline that ends the text, but in Python it does. A lookbehind keeps the Python behaviour.`);
          return this.leaf('(?<![^\\n])');
        }
        return this.leaf('^');
      }
      case 'eolLf':
        if (this.js) {
          this.safe('line-anchors', 'With the m flag, JavaScript also treats \\r, U+2028 and U+2029 as line ends. This pattern uses only \\n, so the anchors were written as lookarounds. If your text has only \\n line ends, plain ^ and $ with the m flag do the same.');
          return this.leaf('(?=\\n|$)');
        }
        return this.leaf('$');
      case 'bolJs':
      case 'eolJs':
        this.safe('line-anchors', this.java ? 'With the m flag, JavaScript treats \\n, \\r, U+2028 and U+2029 as line ends. Java adds U+0085 and takes \\r\\n as one line end, so the anchors were written as lookarounds to keep the JavaScript list.' : `With the m flag, JavaScript also treats \\r, U+2028 and U+2029 as line ends; ${T} uses only \\n. The anchors were written as lookarounds to keep that. If your text has only \\n line ends, plain ^ and $ with the m flag do the same.`);
        return this.leaf(k === 'bolJs' ? `(?<![^${jsEnds}])` : `(?![^${jsEnds}])`);
    }
  }

  /** What stands directly before and after the \\b being written. */
  beside: { before: Node | undefined; after: Node | undefined } | null = null;

  wordb(neg: boolean, mode: EscMode): Out {
    if (mode === 'java') {
      this.note('differs', 'java-word-boundary', 'Java counts an accent mark that is a character of its own as part of the word before it, and before Java 19 \\b also counted letters outside ASCII. Here \\b knows only ASCII letters, digits and "_". Text in plain ASCII is not affected.', { pattern: 'a\\b', flags: '', input: 'a\u0301' });
      mode = 'ascii';
    }
    const it = { t: 'esc' as const, k: 'w' as const, mode, neg: false };
    const beside = this.beside;
    this.beside = null;
    const plain = neg ? '\\B' : '\\b';
    if (this.py) {
      // Before 3.14, \B did not match in an empty string.
      const body = neg ? '(?!\\b)' : '\\b';
      if (neg) this.safe('non-boundary', 'Before Python 3.14, \\B did not match in an empty string. (?!\\b) behaves the same in every version.');
      if (this.nativeEsc(it, false)) return this.leaf(body);
      if (mode === 'ascii') return this.explainEsc(it), this.leaf(`(?a:${body})`);
      if (mode === 'py') return this.leaf(`(?u:${body})`);
      if ((mode === 'pcre' || mode === 'pyregex') && this.cfg.wide) {
        this.set([it], false, null); // adds the note about \w
        return this.leaf(body);
      }
    } else if (this.rx) {
      if (this.nativeEsc(it, false)) {
        if (neg) this.safe('non-boundary', 'Before Python 3.14, \\B did not match in an empty string. (?!\\b) behaves the same in every version.');
        return this.leaf(neg ? '(?!\\b)' : '\\b');
      }
      this.safe('word-boundary', 'The regex module\'s \\b counts accent marks and a few other characters as part of a word. It was written as lookarounds that use the list of the source.');
    } else if (this.java) this.safe('word-boundary', 'Java\'s \\b treats an accent mark after a letter as part of the word, and before Java 19 it also counted letters outside ASCII. It was written as lookarounds, which mean the same in every Java version.');
    else if (this.js && this.cfg.wide && (mode === 'ascii' || mode === 'jsiu')) return this.leaf(plain, this.parsed.node && this.anyFold ? mode === 'jsiu' : null);
    else if (this.nativeEsc(it, false)) return this.leaf(plain);
    const w = this.set([it], false, null);
    if (this.java && mode !== 'ascii') this.astralBehind = true; // the lookbehind has to see letters outside the BMP whole
    // Next to a character that is certainly part of a word, one side of the test is already known.
    const wordAfter = wordEdge(beside?.after, it, true);
    const wordBefore = wordEdge(beside?.before, it, false);
    if (this.lists && wordAfter !== wordBefore) return this.leaf(wordAfter ? `(?<${neg ? '=' : '!'}${w.text})` : `(?${neg ? '=' : '!'}${w.text})`, w.need);
    const [a, b] = neg ? ['=', '!'] : ['!', '='];
    return this.leaf(`(?:(?<=${w.text})(?${a}${w.text})|(?<!${w.text})(?${b}${w.text}))`, w.need);
  }
  /** Only worry about \b under the i flag when the pattern uses that flag at all. */
  get anyFold(): boolean { return some(this.parsed.node, (n) => (n.t === 'char' || n.t === 'set' || n.t === 'backref') && n.i !== null); }

  // --- groups ---

  group(n: Extract<Node, { t: 'group' }>, follow: boolean, set: Set<number>): Out {
    const no = ++this.outGroups;
    this.groupMap[n.n] = no;
    let open = '(';
    if (n.name !== null) {
      const name = this.outName(n.name, n.n);
      open = this.py || this.rx ? `(?P<${name}>` : `(?<${name}>`;
    }
    const b = this.gen(n.body, follow, set);
    return { text: `${open}${b.text})`, prec: 'atom', need: b.need };
  }

  /** (?|...): each alternative numbers its groups from the same place. */
  branchReset(n: Extract<Node, { t: 'alt' }>, follow: boolean, set: Set<number>): Out {
    if (!this.rx && !this.pcre) this.note('cannot', 'branch-reset', `In (?|...) the alternatives share their group numbers, and ${NAMES[this.target]} cannot do that. Use (?:...) and read whichever group matched.`);
    const from = this.outGroups;
    let most = from;
    const parts = n.items.map((x) => {
      this.outGroups = from;
      const o = this.gen(x, follow, set);
      most = Math.max(most, this.outGroups);
      return o;
    });
    this.outGroups = most;
    const { outs, need } = this.agree(parts, false);
    return { text: `(?|${outs.map((o) => o.text).join('|')})`, prec: 'atom', need };
  }

  outName(name: string, group: number): string {
    const all = this.parsed.shared.get(name);
    if (all && all[0] !== group) {
      if (this.pcre) {
        this.safe('duplicate-name', 'Several groups have the same name. PCRE2 allows that with the J flag.');
        return this.outName(name, all[0]!);
      }
      if (this.js && all.every((a, k) => all.slice(k + 1).every((b) => eitherOr(this.parsed.node, a, b)))) {
        this.safe('duplicate-name', 'Several groups have the same name. JavaScript allows that in different alternatives, for example from Node 23 and Chrome 125 on.');
        return this.outName(name, all[0]!);
      }
      let other = '';
      for (let k = all.indexOf(group) + 1; !other || [...this.names.values(), ...this.parsed.names.keys()].includes(other); k++) other = this.java ? `${this.outName(name, all[0]!)}x${k}` : `${this.outName(name, all[0]!)}_${k}`;
      this.names.set(`${name} ${group}`, other);
      this.note('differs', 'duplicate-name', `${NAMES[this.target]} allows a group name once${this.rx ? ' for each group number' : this.js ? ' unless the groups are in different alternatives' : ''}, so the second "${name}" became "${other}". Read both, and use the one that matched.`);
      return other;
    }
    const known = this.names.get(name);
    if (known) return known;
    const ok = this.java ? /^[A-Za-z][A-Za-z0-9]*$/.test(name) : this.py || this.rx ? /^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(name) && name.normalize('NFKC') === name : this.pcre ? /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && name.length <= 32 : /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(name);
    let out = name;
    if (!ok) {
      out = this.java ? name.replace(/[^A-Za-z0-9]/g, '').replace(/^(?![A-Za-z])/, 'g') : name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=\d)/, '_').slice(0, 28) || '_';
      while ([...this.names.values(), ...this.parsed.names.keys()].includes(out)) out += this.java ? 'x' : '_';
      this.note('differs', 'renamed-group', `${NAMES[this.target]} does not allow the group name "${name}", so it was renamed to "${out}". Update the code that reads it.`);
    }
    this.names.set(name, out);
    return out;
  }

  atomic(body: Node, set: Set<number>): Out {
    if (!canBacktrack(body)) return this.gen(body, false, set); // nothing to give up, so plain is the same
    if (this.js) {
      const no = ++this.outGroups;
      this.helperAt.push(no);
      const b = this.gen(body, false, set);
      // Inside a lookbehind JavaScript works from right to left, so the piece that looks comes last.
      return { text: this.backward ? `\\${no}(?<=(${b.text}))` : `(?=(${b.text}))\\${no}`, prec: 'seq', need: b.need };
    }
    const b = this.gen(body, false, set);
    if (this.py) this.safe('needs-version', 'Atomic groups and possessive quantifiers need Python 3.11 or newer.');
    return { text: `(?>${b.text})`, prec: 'atom', need: b.need };
  }

  quant(n: Extract<Node, { t: 'quant' }>, follow: boolean, set: Set<number>): Out {
    if (n.kind === 'possessive' && (this.js || !canBacktrack({ ...n, kind: 'greedy' }))) return this.atomic({ ...n, kind: 'greedy' }, set);
    if (this.pcre && (n.min > 65535 || (n.max !== Infinity && n.max > 65535))) this.note('cannot', 'repeat-limit', 'PCRE2 does not allow a repeat count above 65535.');
    this.loopNotes(n);
    // Python and Java run each pass of a possessive loop on its own; an atomic group around a plain loop does not.
    if (n.kind === 'possessive' && (this.py || this.java || this.rx) && n.body.t !== 'atomic' && canBacktrack(n.body)) return this.atomic({ ...n, kind: 'greedy' }, set);
    const b = this.gen(n.body, follow && n.min > 0 && n.max === 1, set);
    if (n.max === 1 && n.min === 1 && n.kind !== 'possessive') return b;
    const zero = len(n.body).max === 0;
    const body = zero || b.text === '' ? `(?:${b.text})` : this.asAtom(b);
    const { min, max } = n;
    const count = max === Infinity ? (min === 0 ? '*' : min === 1 ? '+' : `{${min},}`) : min === 0 && max === 1 ? '?' : min === max ? `{${min}}` : `{${min},${max}}`;
    if (n.kind === 'possessive' && this.py) this.safe('needs-version', 'Atomic groups and possessive quantifiers need Python 3.11 or newer.');
    return { text: body + count + (n.kind === 'lazy' ? '?' : n.kind === 'possessive' ? '+' : ''), prec: 'quant', need: b.need };
  }

  loopNotes(n: Extract<Node, { t: 'quant' }>): void {
    const other = this.src === 'js' ? NAMES[this.target] : NAMES[this.src];
    const u = this.src === 'pcre2' ? 'u' : '';
    const both = (this.rx || this.fromRx) && (this.py || this.src === 'python'); // re and regex agree on empty passes
    if ((this.rx || this.fromRx) && n.max > 1 && canBacktrack(n.body) && captures(n.body).some((g) => some(this.parsed.node, (x) => (x.t === 'backref' || x.t === 'cond') && x.n === g)))
      this.note('differs', 'loop-backreference', 'Older versions of the regex module (seen in 2026.9.29, gone in 2027.1.1) take a shortcut when a group in a loop is used by a backreference. When the loop can split the text in more than one way, they can miss a match or report a shorter one.', { pattern: '(\\w+)*\\1', flags: u, input: 'abccccd' });
    if ((this.rx || this.fromRx) && !this.crossJs && n.max > 1 && nullable(n.body) && hasCapture(n.body) && some(this.parsed.node, (x) => x.t === 'backref'))
      this.note('differs', 'loop-backreference', 'Older versions of the regex module (seen in 2026.9.29, gone in 2027.1.1) can leave other text in a group that is repeated and can match nothing, when a backreference elsewhere in the pattern made them try again. What the whole pattern matches stays the same.', { pattern: '.?(-+)x+(1*)+(\\1{2}n)', flags: u, input: '--x11----n' });
    if ((this.rx || this.fromRx) && n.min !== n.max && some(n.body, (x) => x.t === 'cond' || (x.t === 'backref' && (!alwaysSet(this.parsed.node).has(x.n) || !this.bodies.has(x.n) || canBacktrack(this.bodies.get(x.n)!)))))
      this.note('differs', 'optional-conditional', 'Older versions of the regex module (seen in 2026.9.29, gone in 2027.1.1) remember that an optional part with a conditional or a backreference did not match, even after the group it refers to has changed. They can then miss a match.', { pattern: '(?:x|(x))a(\\1,)?b', flags: u, input: 'xax,b' });
    if ((this.java || this.src === 'java') && n.max > 1 && nullable(n.body) && len(n.body).max > 0)
      this.note('differs', 'empty-loops', `The part being repeated can match an empty string. Java leaves the loop as soon as one pass matches nothing, even when more passes are required, while ${NAMES[this.java ? this.src : this.target]} carries on. Matches or groups can differ.`, { pattern: '(?:a|^){2}b', flags: u, input: 'ab' });
    if ((this.java || this.src === 'java') && !this.crossJs && emptyPassUnset(n, this.src === 'java'))
      this.note('differs', 'empty-loops', `The group being repeated can match an empty string. When an extra pass matches nothing, the group is left unset in Java and holds an empty string in ${NAMES[this.java ? this.src : this.target]}.`, { pattern: '()*a', flags: u, input: 'a' });
    if (!this.crossJs) {
      if (n.max > 1 && mayPreferEmpty(n.body) && !both)
        this.note('differs', 'empty-loops', `The part being repeated can match an empty string. ${NAMES[this.src]} and ${NAMES[this.target]} stop such loops at different moments, so matches or groups can differ.`, { pattern: '(|1){0,2}-', flags: u, input: '1-' });
      return;
    }
    if (n.max > 1) {
      const always = alwaysSet(n.body);
      if (captures(n.body).some((g) => !always.has(g)))
        this.note('differs', 'loop-captures', `JavaScript clears the groups inside a loop at the start of each pass. ${other} keeps the text from an earlier pass, so a group can hold a value there and be undefined in JavaScript.`, { pattern: '(?:(a)|b)*', flags: u, input: 'ab' });
    }
    if (n.max > n.min && nullable(n.body) && (hasCapture(n.body) || mayPreferEmpty(n.body)))
      this.note('differs', 'empty-loops', `The part being repeated can match an empty string. JavaScript refuses an empty pass and tries something else, while ${other} accepts it and leaves the loop. Matches or groups can differ.`, { pattern: '(?:|a)*', flags: u, input: 'a' });
  }

  backref(n: Extract<Node, { t: 'backref' }>, set: Set<number>): Out {
    const no = this.groupMap[n.n] ?? this.firstMap[n.n];
    const name = [...this.parsed.names].find(([x, g]) => g === n.n && !this.parsed.shared.has(x))?.[0];
    const text = name === undefined ? `\\${no}` : this.py || this.rx ? `(?P=${this.outName(name, n.n)})` : `\\k<${this.outName(name, n.n)}>`;
    let need: Need = null;
    if (this.js && this.spell && n.i !== null) this.note('cannot', 'mixed-case-backreference', 'A backreference that ignores case inside a pattern that is otherwise case sensitive needs inline modifiers, and JavaScript engines do not handle those reliably yet.');
    const kind = textKind(this.bodies.get(n.n) ?? { t: 'dot', excl: 'none' });
    if (kind !== 'caseless') {
      if (n.i === null) need = false;
      else {
        need = true;
        const plain = (f: Fold) => (f === 'js' && kind === 'ascii' ? 'ascii' : f);
        const have: Fold = this.py && this.cfg.wide ? 'pylow' : this.fold;
        if (plain(n.i) !== plain(have)) {
          this.srcFold = n.i;
          const base = [0x6b, 0x73, 0x69, 0xe9, 0xdf].find((c) => String(variants(c, n.i!)) !== String(variants(c, have)));
          if (base !== undefined) this.foldNote([...variants(base, n.i), ...variants(base, have)].find((c) => variants(base, n.i!).includes(c) !== variants(base, have).includes(c))!, base, true);
        }
      }
    }
    if (this.java && need === true)
      this.safe('case-backreference', 'On Java 17 and older, a backreference that ignores case throws an IndexOutOfBoundsException when the group holds a character outside the Basic Multilingual Plane, such as an emoji. Java 21 does not.');
    if (!this.crossJs || set.has(n.n)) return this.leaf(text, need);
    if (this.src === 'js' && this.java) {
      this.note('differs', 'unset-backreference', `Group ${n.n} may not have matched when \\${n.n} is reached. JavaScript then matches the empty string, but Java fails, and Java has no conditional groups to test for it.`, { pattern: '(a)?\\1b', flags: this.parsed.unit === 'codepoint' ? 'u' : '', input: 'b' });
      return this.leaf(text, need);
    }
    if (this.src === 'js') {
      this.safe('unset-backreference', `Group ${n.n} may not have matched when \\${n.n} is reached. JavaScript then matches the empty string, but ${NAMES[this.target]} fails. A conditional keeps the JavaScript behaviour.`);
      return this.leaf(`(?(${no})${text})`, need);
    }
    this.note('differs', 'unset-backreference', `Group ${n.n} may not have matched when \\${n.n} is reached. ${NAMES[this.src]} then fails to match, but JavaScript treats the reference as empty and carries on. JavaScript has no way to test for this.`, { pattern: '(a)?\\1b', flags: this.src === 'pcre2' ? 'u' : '', input: 'b' });
    return this.leaf(text, need);
  }

  cond(n: Extract<Node, { t: 'cond' }>, follow: boolean, set: Set<number>): Out {
    if (this.js || this.java) {
      if (this.js && n.yes.t === 'backref' && n.yes.n === n.n && n.no.t === 'empty') return this.backref(n.yes, new Set([n.n]));
      this.note('cannot', 'conditional', `${NAMES[this.target]} has no conditional groups (?(1)yes|no). Write the two cases as separate alternatives.`);
      return this.leaf('');
    }
    const branches = [this.gen(n.yes, follow, new Set([...set, n.n])), this.gen(n.no, follow, set)];
    const { outs, need } = this.agree(branches, false);
    const [yes, no] = outs.map((o) => (o.prec === 'alt' ? `(?:${o.text})` : o.text));
    return { text: `(?(${this.groupMap[n.n] ?? n.n})${yes}${no ? `|${no}` : ''})`, prec: 'atom', need };
  }

  // --- lookaround ---

  look(n: Extract<Node, { t: 'look' }>, set: Set<number>): Out {
    const { backward } = this;
    this.backward = !n.ahead;
    const out = this.lookaround(n, set);
    this.backward = backward;
    return out;
  }
  backward = false;

  lookaround(n: Extract<Node, { t: 'look' }>, set: Set<number>): Out {
    if (n.ahead) {
      const b = this.gen(n.body, false, set);
      return { text: `(?${n.neg ? '!' : '='}${b.text})`, prec: 'atom', need: b.need };
    }
    const body = n.body;
    // JavaScript and the regex module match lookbehinds from right to left, the others from left to right.
    const back = (f: Target) => f === 'js' || f === 'pyregex';
    if (back(this.src) !== back(this.target)) {
      const loose = some(body, (x) => x.t === 'backref' || x.t === 'cond' || (x.t === 'atomic' && canBacktrack(x.body)) || (x.t === 'quant' && x.kind === 'possessive' && canBacktrack({ ...x, kind: 'greedy' })) || (x.t === 'quant' && hasCapture(x.body)));
      const uneven = hasCapture(body) && some(body, (x) => len(x).min !== len(x).max);
      if (loose || uneven)
        this.note('cannot', 'lookbehind-direction', `${NAMES[back(this.src) ? this.src : this.target]} matches lookbehinds from right to left and ${NAMES[back(this.src) ? this.target : this.src]} from left to right. With groups, backreferences or atomic parts inside, the results would not be the same.`);
    }
    const open = `(?<${n.neg ? '!' : '='}`;
    const make = (b: Out): Out => ({ text: `${open}${b.text})`, prec: 'atom', need: b.need });
    if (this.js || this.rx) return make(this.gen(body, false, set));

    const groups = this.bodies;
    if (this.java) {
      if (some(body, (x) => x.t === 'backref')) {
        this.note('cannot', 'lookbehind-width', 'Java does not allow a backreference inside a lookbehind.');
        return this.leaf('');
      }
      // Java looks at how the lookbehind is written: an open-ended repeat is refused even inside {0}.
      if (len(body, { groups }).max === Infinity || some(body, (x) => x.t === 'quant' && x.max === Infinity)) {
        this.note('cannot', 'lookbehind-width', 'Java needs every lookbehind to have a maximum length it can work out, and this one has none.');
        return this.leaf('');
      }
      // Nor does it work out a repeated group with a choice inside, unless the group is atomic. \b becomes such a choice here.
      const choice = (x: Node): boolean => x.t === 'alt' || x.t === 'quant' || x.t === 'wordb' || x.t === 'cond' || (x.t === 'set' && x.items.some((it) => it.t === 'esc' && it.neg && it.mode !== 'ascii')) || children(x).some(choice);
      if (some(body, (x) => x.t === 'quant' && x.max > 1 && (x.body.t !== 'atomic' || !canBacktrack(x.body.body)) && (x.kind !== 'possessive' || x.min === x.max) && choice(x.body))) {
        this.note('cannot', 'lookbehind-width', 'Java cannot work out the length of a lookbehind that repeats a group with a choice inside, such as (?:a|b){1,2}. Write the repeats out.');
        return this.leaf('');
      }
      if (!astralSafe(body)) this.astralBehind = true;
      return make(this.gen(body, false, set));
    }
    if (this.pcre) {
      const problem = pcreLookbehindError(body, groups, false);
      if (problem) {
        this.note('cannot', 'lookbehind-width', `${problem}.`);
        return this.leaf('');
      }
    }
    const width = (x: Node) => len(x, { groups });
    const { min, max } = width(body);
    if (min === max) return make(this.gen(body, false, set));
    const parts = splitAlternatives(body);
    const fixed = parts.every((p) => width(p).min === width(p).max);
    if (this.py) {
      if (!fixed || hasCapture(body)) {
        this.note('cannot', 'lookbehind-width', 'Python needs every lookbehind to have a fixed length, and this one can vary. The third-party regex module allows it: convert to pyregex instead.');
        return this.leaf('');
      }
      this.safe('lookbehind-split', 'Python needs every lookbehind to have a fixed length, so the alternatives were split into one lookbehind each.');
      const { outs, need } = this.agree(parts.map((p) => make(this.gen(p, false, set))), n.neg);
      if (n.neg) return { text: outs.map((o) => o.text).join(''), prec: 'seq', need };
      return { text: outs.map((o) => o.text).join('|'), prec: 'alt', need };
    }
    if (!fixed || body.t !== 'alt') this.safe('needs-version', 'A lookbehind whose length varies needs PCRE2 10.43 or newer.');
    return make(this.gen(body, false, set));
  }

  // --- whole-pattern differences ---

  wholePattern(): void {
    const { parsed } = this;
    const byR = parsed.unit === 'byte' && some(parsed.node, (n) => n.t === 'set' && n.stray === true) && !some(parsed.node, (n) => n.t === 'dot' || (n.t === 'set' && n.neg));
    if (parsed.unit !== 'codepoint' && !unitSafe(parsed.node, parsed.unit === 'byte'))
      this.note(
        'differs',
        'code-units',
        parsed.unit === 'utf16'
          ? `Without the u flag, JavaScript sees an emoji as two characters, so "." matches half of it. ${NAMES[this.target]} sees one. If you add u to the source pattern, both agree.`
          : `Without UTF mode, PCRE2 works on bytes, so ${byR ? '\\R matches half of "Å"' : '"." matches half of "é"'}. ${NAMES[this.target]} sees whole characters. If you add u to the source pattern, both agree.`,
        { pattern: byR ? '\\R' : '.', flags: '', input: parsed.unit === 'utf16' ? '😀' : byR ? 'Å' : 'é' },
      );
    const other = NAMES[this.java ? this.src : this.target]; // in notes about Java
    const fromJava = this.src === 'java';
    const stops = fromJava || this.fromRx; // \G does not move after an empty match
    if ((this.src === 'js' || fromJava) !== this.steps && mayPreferEmpty(parsed.node))
      this.note('differs', 'empty-matches', `Only when you look for all matches: after an empty match, ${NAMES[this.steps ? this.target : this.src]} moves on one character, while ${NAMES[this.steps ? this.src : this.target]} first tries for a longer match at the same place. The first match is not affected by this.`, { pattern: '|a', flags: this.src === 'pcre2' ? 'u' : '', input: 'a' });
    if ((this.java || fromJava) && parsed.unit !== 'utf16' && nullable(parsed.node))
      this.note('differs', 'empty-in-pair', 'Only when you look for all matches: after an empty match Java moves on by half of a character outside the Basic Multilingual Plane, such as an emoji, so it can report an empty match in the middle of one. Other text is not affected.', { pattern: 'a?', flags: this.src === 'python' || stops ? '' : 'u', input: '\u{1F600}' });
    if (this.java || fromJava) {
      const stale = staleGroups(parsed.node, fromJava);
      if (stale.length)
        this.note('differs', 'stale-groups', `Java does not always clear a group when it backs out of an attempt. That can happen to a group inside an atomic group, a possessive repeat, a lookaround or a repeated group: here, group ${stale.join(', ')}. Java may then report text for it that ${other} does not. A backreference to such a group can change the match as well.`, { pattern: '(?=(b))c|K', flags: this.src === 'pcre2' ? 'u' : '', input: 'bK' });
    }
    if (fromJava) {
      const behind = halfBehind(parsed);
      if (behind || (parsed.lastAstral === -1 && startsWithDot(parsed.node).dot && testsBefore(parsed.node)))
        this.note('differs', 'half-characters', `Java reads text in halves of an emoji (UTF-16 units) unless the pattern itself contains such a character, for a lookbehind after it. Here "." ${behind ? 'or a lookbehind' : ''} can then start in the middle of one. ${NAMES[this.target]} sees whole characters. Text without emoji is not affected.`.replace('  ', ' '), { pattern: '\\B.', flags: '', input: 'a\u{1F600}' });
    }
    if (stops && parsed.sticky && nullable(parsed.node) && !this.rx)
      this.note('differs', 'sticky-empty', `Only when you look for all matches: in ${NAMES[this.src]}, a pattern that starts with \\G stops after an empty match, while ${NAMES[this.target]} moves on one character and tries again. The first match is not affected.`, { pattern: '\\Ga?', flags: '', input: 'b' });
    if (parsed.sticky && this.py)
      this.note('differs', 'sticky', 'Python has no flag that pins the match to the start position. Call pattern.match(text, pos) instead of search(), and do not use finditer().', stops ? { pattern: '\\Ga', flags: '', input: 'ba' } : { pattern: 'a', flags: this.src === 'js' ? 'uy' : 'uA', input: 'ba' });
    if (parsed.sticky && this.java)
      this.note('differs', 'sticky', 'Java has no flag that pins the match to the start position. Set matcher.region(pos, text.length()) and call lookingAt() instead of find().', stops ? { pattern: '\\Ga', flags: '', input: 'ba' } : { pattern: 'a', flags: this.src === 'js' ? 'uy' : 'uA', input: 'ba' });
  }
}

/** In reading order, without spans that sit inside another one. */
const tidy = (spans: Span[]): Span[] => {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  return sorted.filter((s, i) => !sorted.some((o, k) => k !== i && o[0] <= s[0] && o[1] >= s[1] && (o[0] !== s[0] || o[1] !== s[1] || k < i)));
};

const flipCase = (s: string): string => s[0] + (s[1] === s[1]!.toLowerCase() ? s[1]!.toUpperCase() : s[1]!.toLowerCase()) + s.slice(2);
const samePlan = (a: { inline: string[]; raw: Range[]; apart: string[] }, b: typeof a) => a.inline.join() === b.inline.join() && a.apart.join() === b.apart.join() && String(a.raw) === String(b.raw);

/**
 * The regex module joins alternatives that are one character long, and stops with an internal error when
 * that gives a set with an item and its opposite, as in \p{L}|\P{L}. Returns the later alternative of each such pair.
 */
const opposites = (branches: Node[]): number[] => {
  const seen = new Set<string>();
  return branches.flatMap((b, k) => {
    if (b.t !== 'set') return [];
    const keys = b.items.flatMap((it) => (it.t === 'prop' || it.t === 'esc' ? [[JSON.stringify({ ...it, neg: 0 }), it.neg !== b.neg] as const] : []));
    const clash = keys.some(([key, neg]) => seen.has(`${key}${!neg}`));
    for (const [key, neg] of keys) seen.add(`${key}${neg}`);
    return clash ? [k] : [];
  });
};

/** Is there a test of the surroundings, such as \b or a lookaround, before the first character of a match? */
const testsBefore = (n: Node): boolean => {
  if (n.t === 'look' || n.t === 'wordb') return true;
  if (n.t === 'assert') return n.k !== 'bos'; // never true inside a character
  if (n.t !== 'seq') return children(n).some(testsBefore);
  for (const x of n.items) {
    if (testsBefore(x)) return true;
    if (len(x).min > 0) return false;
  }
  return false;
};

/**
 * Groups that java.util.regex may fill in on a path it later abandons, without clearing them again.
 * It does not restore groups after an atomic group, a possessive repeat, a lookaround or a repeated
 * group once the rest of the pattern fails. A group that every match sets is always overwritten.
 */
export const staleGroups = (root: Node, inJava: boolean): number[] => {
  const always = alwaysSet(root);
  const out = new Set<number>();
  /**
   * @param once inside an atomic group or a lookaround: wrong only when the final match does not set the group again
   * @param looped inside a repeat: a pass that is given back leaves its text behind
   */
  const visit = (n: Node, once: boolean, looped: boolean): void => {
    if (n.t === 'group' && (looped || (once && !always.has(n.n)))) out.add(n.n);
    if (n.t === 'atomic' || n.t === 'look') once = true;
    if (n.t === 'quant' && (n.max > 1 || n.kind === 'possessive')) {
      // Java restores a capture group that is itself repeated, unless that happens inside another repeat.
      if (n.body.t === 'group' && (!inJava || repeatsGroup(n)) && n.kind !== 'possessive' && len(n.body).max > 0) {
        if (looped || (once && !always.has(n.body.n))) out.add(n.body.n);
        return visit(n.body.body, once, true);
      }
      looped = true;
    }
    for (const c of children(n)) visit(c, once, looped);
  };
  visit(root, false, false);
  return [...out].sort((a, b) => a - b);
};

/**
 * Can the first character of a match be taken by a "."? Java tries to start a match
 * in the middle of a surrogate pair, and only "." accepts the second half there.
 */
const startsWithDot = (n: Node): { dot: boolean; empty: boolean } => {
  switch (n.t) {
    case 'char':
      return { dot: false, empty: false };
    case 'set':
      return { dot: n.dot === true, empty: false };
    case 'dot':
      return { dot: n.excl !== 'js', empty: false };
    case 'grapheme':
      return { dot: true, empty: false };
    case 'assert':
      // A match that must begin at the start of the text never begins inside a pair.
      return { dot: false, empty: n.k !== 'bos' };
    case 'look':
      // A group filled in by a lookahead can be matched again by a backreference.
      return { dot: n.ahead && startsWithDot(n.body).dot, empty: true };
    case 'group':
    case 'atomic':
      return startsWithDot(n.body);
    case 'quant': {
      const b = startsWithDot(n.body);
      return { dot: b.dot, empty: b.empty || n.min === 0 };
    }
    case 'seq': {
      let dot = false;
      for (const x of n.items) {
        const r = startsWithDot(x);
        dot ||= r.dot;
        if (!r.empty) return { dot, empty: false };
      }
      return { dot, empty: true };
    }
    case 'alt':
    case 'cond': {
      const rs = children(n).map(startsWithDot);
      return { dot: rs.some((r) => r.dot), empty: rs.some((r) => r.empty) };
    }
    default:
      return { dot: false, empty: true };
  }
};

/** True when the first (or last) character this node matches is always a word character of the given kind. */
const wordEdge = (n: Node | undefined, word: Extract<SetItem, { t: 'esc' }>, first: boolean): boolean => {
  if (!n) return false;
  const isWord = (cp: number) => itemMatches(word, cp);
  switch (n.t) {
    case 'char':
      return (n.i ? variants(n.cp, n.i) : [n.cp]).every(isWord);
    case 'set':
      return !n.neg && n.i === null && n.items.length > 0 && n.items.every((x) => (x.t === 'range' ? x.hi - x.lo < 256 && Array.from({ length: x.hi - x.lo + 1 }, (_, k) => x.lo + k).every(isWord) : x.t === 'esc' && !x.neg && (x.k === 'w' ? x.mode === 'ascii' || x.mode === word.mode : x.k === 'd' && (x.mode === 'ascii' || ['py', 'uni', 'pcre'].includes(word.mode)))));
    case 'group':
    case 'atomic':
      return wordEdge(n.body, word, first);
    case 'quant':
      return n.min > 0 && wordEdge(n.body, word, first);
    case 'seq':
      return wordEdge(first ? n.items[0] : n.items[n.items.length - 1], word, first);
    case 'alt':
      return n.items.every((x) => wordEdge(x, word, first));
    default:
      return false;
  }
};

/** The same tree without capture groups and without positions, for text that is written a second time. */
const uncaptured = (n: Node): Node => {
  const { span: _, ...x } = n;
  switch (x.t) {
    case 'group':
      return uncaptured(x.body);
    case 'atomic':
    case 'look':
    case 'quant':
      return { ...x, body: uncaptured(x.body) };
    case 'cond':
      return { ...x, yes: uncaptured(x.yes), no: uncaptured(x.no) };
    case 'alt': {
      const { reset: __, ...rest } = x;
      return { ...rest, items: x.items.map(uncaptured) };
    }
    case 'seq':
      return { ...x, items: x.items.map(uncaptured) };
    default:
      return x;
  }
};

const splitAlternatives = (n: Node): Node[] => (n.t === 'alt' ? n.items.flatMap(splitAlternatives) : [n]);

/**
 * True when it cannot matter that the source counts UTF-16 units or bytes:
 * nothing in the pattern can match part of a character on its own.
 */
const unitSafe = (root: Node, bytes: boolean): boolean => {
  if (bytes && some(root, (n) => n.t === 'set' && n.items.some((x) => x.t === 'esc' && (x.k === 'h' || x.k === 'v')))) return false;
  const wide = (n: Node) => n.t === 'dot' || (n.t === 'set' && (n.neg || n.items.some((x) => (x.t === 'range' ? x.hi > 127 : x.t === 'ranges' ? x.neg : x.neg)))) || (n.t === 'char' && n.cp > 0x10ffff);
  if (nullable(root)) {
    // Empty matches are found between the halves of a character too.
    const items = root.t === 'seq' ? root.items : [root];
    if (items[0]?.t !== 'assert' || items[0].k !== 'bos') return false;
  }
  // \R matches the byte 0x85, which is also the second half of characters such as "Å".
  // That is harmless only when \R always starts right after plain text.
  if (some(root, (n) => n.t === 'set' && n.stray === true)) {
    const first = (root.t === 'seq' ? root.items : [root]).find((n) => n.t !== 'assert' || n.k === 'bos');
    const plain = (n?: Node): boolean => n?.t === 'char' || (n?.t === 'set' && !n.stray && !wide(n)) || (n?.t === 'quant' && n.min > 0 && plain(n.body));
    const anchored = first?.t === 'assert' || plain(first);
    if (!anchored || some(root, (n) => wide(n) || n.t === 'look')) return false;
  }
  if (!some(root, wide)) return true;
  if (some(root, (n) => n.t === 'look' || n.t === 'wordb' || n.t === 'atomic' || n.t === 'backref' || (n.t === 'quant' && n.kind !== 'greedy' && some(n, wide)))) return false;
  // Allow greedy runs such as .* or [^"]* when fixed text separates them.
  let openRun = false;
  const ok = (n: Node): boolean => {
    if (n.t === 'group') return ok(n.body);
    if (n.t === 'seq') return n.items.every(ok);
    if (n.t === 'quant' && wide(n.body)) {
      if (openRun || n.max !== Infinity || n.min > 1) return false;
      openRun = true;
      return true;
    }
    if (some(n, wide)) return false;
    if (len(n).min > 0) openRun = false;
    return true;
  };
  return ok(root);
};

/** What is left of a range when the sorted ranges in `out` are taken away. */
const without = ([lo, hi]: Range, out: Range[]): Range[] => {
  const left: Range[] = [];
  for (const [a, b] of out) {
    if (b < lo || a > hi) continue;
    if (a > lo) left.push([lo, a - 1]);
    lo = b + 1;
  }
  return lo <= hi ? [...left, [lo, hi]] : left;
};

const propLists = new Map<string, Range[] | null>();
/** Every character with a property, as this JavaScript engine knows it. Null when it does not know the property. */
const propList = (prop: Prop): Range[] | null => {
  const key = jsPropName(prop);
  let r = propLists.get(key);
  if (r === undefined) {
    const re = propRegex(prop);
    const out: Range[] = [];
    if (re)
      for (let c = 0; c <= MAX_CP; c++) {
        if (c === 0xd800) c = 0xe000;
        if (!re.test(ch(c))) continue;
        const last = out[out.length - 1];
        if (last && last[1] === c - 1) last[1] = c;
        else out.push([c, c]);
      }
    r = re && out.length > 0 ? out : null;
    propLists.set(key, r);
  }
  return r;
};

/** Numbers that are not decimal digits, such as ² and Ⅷ. */
const otherNumbers = (): Range[] => propList({ kind: 'gc', value: 'N' })!.flatMap((r) => without(r, propList({ kind: 'gc', value: 'Nd' })!));

/** Tries both flag choices for the target and keeps the one with the fewest problems. */
export const generate = (parsed: Parsed, target: Target, only?: boolean): Generated => {
  let best: Generated | null = null;
  let bestCost = Infinity;
  for (const wide of only === undefined ? [true, false] : [only, !only]) {
    let g: Generated;
    try {
      g = new Generator(parsed, { target, wide }).run();
    } catch (e) {
      if (e instanceof WrongConfig) continue;
      throw e;
    }
    if (only !== undefined) return g;
    const cost = g.notes.reduce((s, n) => s + (n.kind === 'cannot' ? 1e6 : n.kind === 'differs' ? 1e4 : n.code === 'needs-version' ? 200 : 0), 0) + g.pattern.length + (wide ? 0 : 0.5);
    if (cost < bestCost) {
      best = g;
      bestCost = cost;
    }
  }
  return best!;
};

export { seq };
