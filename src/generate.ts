/** Writes a pattern tree in the target flavour. */
import { type EscMode, type Flavour, type Fold, type Node, type Note, type Parsed, type SetItem, seq, some, walk } from './ast.ts';
import { alwaysSet, canBacktrack, captures, hasCapture, len, mayPreferEmpty, nullable, pcreLookbehindError, textKind } from './analyse.ts';
import { type Range, MAX_CP, closeOver, complement, escContents, firstDifference, itemMatches, jsPropName, normalise, propRegex, variants } from './charset.ts';
import { pcreProp } from './props.ts';

/** A choice of target flags to try. `wide` is JS u, Python Unicode mode, or PCRE2 UTF+UCP. */
type Config = { target: Flavour; wide: boolean };

/** Whether the i flag has to be on or off for this piece, or null when it makes no difference. */
type Need = boolean | null;
type Out = { text: string; prec: 'atom' | 'quant' | 'seq' | 'alt'; need: Need };

export type ExampleRequest = { pattern: string; flags: string; input: string };
export type Draft = Omit<Note, 'example'> & { ask?: ExampleRequest };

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

const NAMES: Record<Flavour, string> = { js: 'JavaScript', python: 'Python', pcre2: 'PCRE2' };
export const flavourName = (f: Flavour): string => NAMES[f];

const ch = (cp: number) => String.fromCodePoint(cp);
const show = (cp: number) => (/[\p{L}\p{N}\p{P}\p{S}]/u.test(ch(cp)) ? `"${ch(cp)}" (U+${cp.toString(16).toUpperCase().padStart(4, '0')})` : `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);

export const literal = (cp: number, target: Flavour, inClass: boolean): string => {
  const c = ch(cp);
  if (cp === 10) return '\\n';
  if (cp === 13) return '\\r';
  if (cp === 9) return '\\t';
  if (cp === 12) return '\\f';
  if (cp >= 0x20 && cp < 0x7f) {
    if (inClass) return '\\]^-['.includes(c) || (target === 'js' && c === '/') || (target === 'python' && '&~|'.includes(c)) ? `\\${c}` : c;
    return '\\^$.*+?()[]{}|'.includes(c) || (target === 'js' && c === '/') ? `\\${c}` : c;
  }
  if (cp < 0x80) return `\\x${cp.toString(16).toUpperCase().padStart(2, '0')}`;
  if (/^[\p{L}\p{N}\p{P}\p{S}]$/u.test(c)) return c;
  const hex = cp.toString(16).toUpperCase();
  if (target === 'pcre2') return `\\x{${hex}}`;
  if (cp <= 0xffff) return `\\u${hex.padStart(4, '0')}`;
  return target === 'js' ? `\\u{${hex}}` : `\\U${hex.padStart(8, '0')}`;
};

const WORD_TEXT = 'A-Za-z0-9_';

class Generator {
  parsed: Parsed;
  cfg: Config;
  target: Flavour;
  base = false;
  notes = new Map<string, Draft>();
  groupMap: number[] = [0];
  outGroups = 0;
  names = new Map<string, string>();
  dots = new Set<string>();
  usesMultiline = false;
  usesModifiers = false;
  helperAt: number[] = [];
  bodies = new Map<number, Node>();
  crossJs: boolean;

  constructor(parsed: Parsed, cfg: Config) {
    this.parsed = parsed;
    this.cfg = cfg;
    this.target = cfg.target;
    this.crossJs = (parsed.flavour === 'js') !== (cfg.target === 'js');
    walk(parsed.node, (n) => {
      if (n.t === 'dot') this.dots.add(n.excl);
      if (n.t === 'assert' && (n.k === 'bolLf' || n.k === 'eolLf' || n.k === 'bolPcre')) this.usesMultiline = true;
      if (n.t === 'group') this.bodies.set(n.n, n.body);
    });
    if (cfg.target === 'js') this.usesMultiline = false;
    if (cfg.target === 'python' && !cfg.wide && some(parsed.node, (n) => (n.t === 'set' && n.items.some((x) => x.t === 'esc' && 'dw'.includes(x.k) && x.mode !== 'ascii')) || (n.t === 'wordb' && n.mode !== 'ascii'))) throw new WrongConfig();
    if (cfg.target === 'js' && !cfg.wide && (this.dots.size || nullable(parsed.node))) throw new WrongConfig();
  }

  get js() { return this.target === 'js'; }
  get py() { return this.target === 'python'; }
  get pcre() { return this.target === 'pcre2'; }
  get src() { return this.parsed.flavour; }
  get fold(): Fold {
    if (this.js) return this.cfg.wide ? 'uni' : 'js';
    if (this.py) return this.cfg.wide ? 'py' : 'ascii';
    return 'uni';
  }

  note(kind: Note['kind'], code: string, message: string, ask?: ExampleRequest): void {
    if (!this.notes.has(code)) this.notes.set(code, { kind, code, message, ...(ask ? { ask } : {}) });
  }
  safe(code: string, message: string): void { this.note('safe', code, message); }

  run(): Generated {
    // Two passes: the first finds out whether the i flag should be on by default.
    let on = 0;
    let off = 0;
    this.count = (n) => (n ? on++ : off++);
    this.gen(this.parsed.node, false, new Set());
    this.count = null;
    // Inline modifiers are new in JavaScript, so mixed patterns spell out both cases instead.
    this.spell = this.js && on > 0 && off > 0;
    this.base = on > 0 && !this.spell && on >= off;
    this.notes.clear();
    this.groupMap = [0];
    this.outGroups = 0;
    this.helperAt = [];
    this.usesModifiers = false;
    const top = this.gen(this.parsed.node, false, new Set());
    let text = this.settle(top).text;

    if (this.js && this.usesModifiers)
      this.safe('needs-version', 'Inline modifiers such as (?i:...) need a JavaScript engine with ES2025 support, for example Node 23 or newer.');
    this.wholePattern();
    if (this.helperAt.length) {
      const shifted = this.groupMap.some((to, from) => to !== from);
      this.note(
        shifted ? 'differs' : 'safe',
        'extra-groups',
        shifted
          ? `JavaScript has no atomic groups, so each one was written as a lookahead plus a backreference. That adds capture groups and moves the numbers: ${this.groupMap.flatMap((to, from) => (to !== from ? [`group ${from} is now ${to}`] : [])).join(', ')}.`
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
    } else if (this.py) {
      if (!this.cfg.wide) flags += 'a';
    } else {
      if (this.cfg.wide) flags += 'u';
      else text = `(*UTF)${text}`;
      if (some(this.parsed.node, (n) => (n.t === 'atomic' && nullable(n.body)) || (n.t === 'quant' && n.kind === 'possessive' && n.min === 0 && !['char', 'set', 'dot'].includes(n.body.t)))) {
        this.safe('auto-possess', 'PCRE2 (seen in 10.49) can miss matches when an optional atomic or possessive group follows a repeat. (*NO_AUTO_POSSESS) switches off the optimisation that causes it.');
        text = `(*NO_AUTO_POSSESS)${text}`;
      }
      if (this.parsed.sticky) flags += 'A';
    }
    return { pattern: text, flags, notes: [...this.notes.values()], groups: this.groupMap, names: this.names, sticky: this.parsed.sticky, wide: this.cfg.wide };
  }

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
    switch (n.t) {
      case 'empty': return this.leaf('', null, 'seq');
      case 'never':
        this.safe('empty-class', '[] never matches in JavaScript but is a syntax error or something else elsewhere. It was written as (?!), which also never matches.');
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
      case 'alt': {
        const { outs, need } = this.agree(n.items.map((x) => this.gen(x, follow, set)), false);
        return { text: outs.map((o) => o.text).join('|'), prec: 'alt', need };
      }
      case 'seq': {
        const seen = new Set(set);
        const raw = n.items.map((x, i) => {
          const o = this.gen(x, follow || n.items.slice(i + 1).some((y) => len(y).min > 0), seen);
          for (const g of alwaysSet(x)) seen.add(g);
          return o;
        });
        const { outs, need } = this.agree(raw, true);
        return { text: this.join(outs), prec: 'seq', need };
      }
    }
  }

  foldNote(differs: number, base: number, viaRef = false): void {
    const f = this.src === 'js' && this.parsed.unit === 'codepoint' ? 'iu' : this.src === 'pcre2' && this.parsed.unit === 'codepoint' ? 'iu' : 'i';
    const inSource = variants(base, this.srcFold!).includes(differs);
    this.note(
      'differs',
      'case-folding',
      `With the i flag, ${NAMES[this.src]} ${inSource ? 'matches' : 'does not match'} ${show(differs)} for ${show(base)}, and ${NAMES[this.target]} ${inSource ? 'does not' : 'does'}. Ordinary ASCII text is not affected.`,
      { pattern: viaRef ? `(${ch(base)})\\1` : ch(base), flags: this.srcAscii ? `${f}a` : f, input: viaRef ? ch(base) + ch(differs) : ch(differs) },
    );
  }
  srcFold: Fold | null = null;
  get srcAscii(): boolean { return this.src === 'python' && this.srcFold === 'ascii'; }

  char(cp: number, i: Fold | null): Out {
    if (this.js && !this.cfg.wide && cp > 0xffff) throw new WrongConfig();
    const text = literal(cp, this.target, false);
    const want: readonly number[] = i ? variants(cp, i) : [cp];
    const same = (have: readonly number[]) => have.length === want.length && want.every((c) => have.includes(c));
    if (this.spell && want.length > 1) {
      this.safe('spelled-out-case', 'Only part of this pattern ignores case. Inline modifiers like (?i:...) are new in JavaScript, so both cases were written out instead.');
      return this.leaf(this.cls(this.ranges(want.map((c) => [c, c]))), false);
    }
    const on = variants(cp, this.fold);
    const okOff = same([cp]);
    const okOn = same(on);
    if (okOff || okOn) return this.leaf(text, okOff && okOn ? null : okOn);
    this.srcFold = i;
    const diff = [...on, ...want].find((c) => on.includes(c) !== want.includes(c))!;
    this.foldNote(diff, cp);
    return this.leaf(text, true);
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
    const prop = (gc: string, no: boolean) => `\\${no ? 'P' : 'p'}{${gc}}`;
    for (const it of items) {
      if (it.t === 'range') lits.push([it.lo, it.hi]);
      else if (it.t === 'ranges') raw.push(...(it.neg ? complement(it.ranges) : it.ranges));
      else if (it.t === 'esc') escs.push(it);
      else if (this.py) {
        if (it.prop.kind === 'gc' && it.prop.value === 'Nd') escs.push({ t: 'esc', k: 'd', mode: 'uni', neg: it.neg });
        else {
          const rs = smallProp(it.prop.value, it);
          if (rs) {
            this.safe('property-expanded', `Python's re has no \\p{...}. \\p{${jsPropName(it.prop)}} is a short list, so its characters were written out (Unicode ${(globalThis as { process?: { versions?: { unicode?: string } } }).process?.versions?.unicode ?? 'data from your browser'}).`);
            raw.push(...(it.neg ? complement(rs) : rs));
          } else this.note('cannot', 'property', `Python's re has no \\p{...}, and \\p{${jsPropName(it.prop)}} is too long to write out. The third-party "regex" module supports it.`);
        }
      } else if (this.js) {
        if (!this.cfg.wide) throw new WrongConfig();
        if (!propRegex(it.prop)) this.note('cannot', 'property', `This JavaScript engine does not know \\p{${jsPropName(it.prop)}}.`);
        fixed.push(it);
        inline.push(prop(jsPropName(it.prop), it.neg));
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
          if (it.mode === 'pcre')
            this.note('differs', 'word-marks', 'With u, \\w in PCRE2 also matches combining marks and all connector punctuation. Python\'s \\w does not, and re has no way to ask for them.', { pattern: '\\w', flags: 'u', input: '\u0301' });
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
    const mismatch = (p: Plan, iOn: boolean): number | null => {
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
      if (this.spell || offPlan.raw.length || escs.length) {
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
      this.safe('dot-newline', `"." in ${NAMES[this.target]} stops only at \\n. In JavaScript it also stops at \\r, U+2028 and U+2029, so those were listed.`);
      return this.leaf(`[^\\n\\r${literal(0x2028, this.target, true)}${literal(0x2029, this.target, true)}]`);
    }
    return this.leaf('.');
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
        this.safe('dollar-newline', `"$" in ${T} also matches just before a final newline. ${this.py ? '\\Z' : '\\z'} matches only at the very end, which is what this pattern asks for.`);
        return this.leaf(this.py ? '\\Z' : '\\z');
      case 'eosnl':
        if (this.js) {
          this.safe('dollar-newline', `"$" in ${NAMES[this.src]} also matches just before a final newline, so "cat$" finds "cat" in "cat\\n". JavaScript's $ does not, so it was written as (?=\\n?$).`);
          return this.leaf('(?=\\n?$)');
        }
        if (!m) return this.leaf('$');
        return this.leaf(this.py ? '(?=\\n?\\Z)' : '\\Z');
      case 'bolLf':
      case 'bolPcre': {
        const strict = k === 'bolPcre' && !follow;
        if (strict && !this.pcre) {
          this.safe('line-start-at-end', 'In PCRE2, multiline "^" does not match after a newline that ends the text. That was kept.');
          return this.js ? this.leaf('(?:^|(?<=\\n)(?=[\\s\\S]))') : this.leaf('(?:\\A|(?<=\\n)(?!\\Z))');
        }
        if (this.js) {
          this.safe('line-anchors', 'With the m flag, JavaScript also treats \\r, U+2028 and U+2029 as line ends. This pattern uses only \\n, so the anchors were written as lookarounds. If your text has only \\n line ends, plain ^ and $ with the m flag do the same.');
          return this.leaf('(?<=^|\\n)');
        }
        if (this.pcre && k === 'bolLf' && !follow) {
          this.safe('line-start-at-end', 'In PCRE2, multiline "^" does not match after a newline that ends the text, but in Python it does. A lookbehind keeps the Python behaviour.');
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
        this.safe('line-anchors', `With the m flag, JavaScript also treats \\r, U+2028 and U+2029 as line ends; ${T} uses only \\n. The anchors were written as lookarounds to keep that. If your text has only \\n line ends, plain ^ and $ with the m flag do the same.`);
        return this.leaf(k === 'bolJs' ? `(?<![^${jsEnds}])` : `(?![^${jsEnds}])`);
    }
  }

  wordb(neg: boolean, mode: EscMode): Out {
    const it = { t: 'esc' as const, k: 'w' as const, mode, neg: false };
    const plain = neg ? '\\B' : '\\b';
    if (this.py) {
      // Before 3.14, \B did not match in an empty string.
      const body = neg ? '(?!\\b)' : '\\b';
      if (neg) this.safe('non-boundary', 'Before Python 3.14, \\B did not match in an empty string. (?!\\b) behaves the same in every version.');
      if (this.nativeEsc(it, false)) return this.leaf(body);
      if (mode === 'ascii') return this.explainEsc(it), this.leaf(`(?a:${body})`);
      if (mode === 'py') return this.leaf(`(?u:${body})`);
      if (mode === 'pcre' && this.cfg.wide) {
        this.set([it], false, null); // adds the note about \w
        return this.leaf(body);
      }
    } else if (this.js && this.cfg.wide && (mode === 'ascii' || mode === 'jsiu')) return this.leaf(plain, this.parsed.node && this.anyFold ? mode === 'jsiu' : null);
    else if (this.nativeEsc(it, false)) return this.leaf(plain);
    const w = this.set([it], false, null);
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
      const name = this.outName(n.name);
      open = this.py ? `(?P<${name}>` : `(?<${name}>`;
    }
    const b = this.gen(n.body, follow, set);
    return { text: `${open}${b.text})`, prec: 'atom', need: b.need };
  }

  outName(name: string): string {
    const known = this.names.get(name);
    if (known) return known;
    const ok = this.py ? /^[\p{XID_Start}_]\p{XID_Continue}*$/u.test(name) && name.normalize('NFKC') === name : this.pcre ? /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) && name.length <= 32 : /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(name);
    let out = name;
    if (!ok) {
      out = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=\d)/, '_').slice(0, 28) || '_';
      while ([...this.names.values(), ...this.parsed.names.keys()].includes(out)) out += '_';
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
      return { text: `(?=(${b.text}))\\${no}`, prec: 'seq', need: b.need };
    }
    const b = this.gen(body, false, set);
    if (this.py) this.safe('needs-version', 'Atomic groups and possessive quantifiers need Python 3.11 or newer.');
    return { text: `(?>${b.text})`, prec: 'atom', need: b.need };
  }

  quant(n: Extract<Node, { t: 'quant' }>, follow: boolean, set: Set<number>): Out {
    if (n.kind === 'possessive' && (this.js || !canBacktrack({ ...n, kind: 'greedy' }))) return this.atomic({ ...n, kind: 'greedy' }, set);
    if (this.pcre && (n.min > 65535 || (n.max !== Infinity && n.max > 65535))) this.note('cannot', 'repeat-limit', 'PCRE2 does not allow a repeat count above 65535.');
    this.loopNotes(n);
    // Python runs each pass of a possessive loop on its own; an atomic group around a plain loop does not.
    if (n.kind === 'possessive' && this.py && n.body.t !== 'atomic' && canBacktrack(n.body)) return this.atomic({ ...n, kind: 'greedy' }, set);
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
    if (!this.crossJs) {
      if (n.max > 1 && mayPreferEmpty(n.body))
        this.note('differs', 'empty-loops', 'The part being repeated can match an empty string. Python and PCRE2 stop such loops at different moments, so matches or groups can differ.', { pattern: '(|1){0,2}-', flags: u, input: '1-' });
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
    const no = this.groupMap[n.n]!;
    const name = [...this.parsed.names].find(([, g]) => g === n.n)?.[0];
    const text = name === undefined ? `\\${no}` : this.py ? `(?P=${this.outName(name)})` : `\\k<${this.outName(name)}>`;
    let need: Need = null;
    if (this.spell && n.i !== null) this.note('cannot', 'mixed-case-backreference', 'A backreference that ignores case inside a pattern that is otherwise case sensitive needs inline modifiers, and JavaScript engines do not handle those reliably yet.');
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
    if (!this.crossJs || set.has(n.n)) return this.leaf(text, need);
    if (this.src === 'js') {
      this.safe('unset-backreference', `Group ${n.n} may not have matched when \\${n.n} is reached. JavaScript then matches the empty string, but ${NAMES[this.target]} fails. A conditional keeps the JavaScript behaviour.`);
      return this.leaf(`(?(${no})${text})`, need);
    }
    this.note('differs', 'unset-backreference', `Group ${n.n} may not have matched when \\${n.n} is reached. ${NAMES[this.src]} then fails to match, but JavaScript treats the reference as empty and carries on. JavaScript has no way to test for this.`, { pattern: '(a)?\\1b', flags: this.src === 'pcre2' ? 'u' : '', input: 'b' });
    return this.leaf(text, need);
  }

  cond(n: Extract<Node, { t: 'cond' }>, follow: boolean, set: Set<number>): Out {
    if (this.js) {
      if (n.yes.t === 'backref' && n.yes.n === n.n && n.no.t === 'empty') return this.backref(n.yes, new Set([n.n]));
      this.note('cannot', 'conditional', 'JavaScript has no conditional groups (?(1)yes|no). Write the two cases as separate alternatives.');
      return this.leaf('');
    }
    const branches = [this.gen(n.yes, follow, new Set([...set, n.n])), this.gen(n.no, follow, set)];
    const { outs, need } = this.agree(branches, false);
    const [yes, no] = outs.map((o) => (o.prec === 'alt' ? `(?:${o.text})` : o.text));
    return { text: `(?(${this.groupMap[n.n] ?? n.n})${yes}${no ? `|${no}` : ''})`, prec: 'atom', need };
  }

  // --- lookaround ---

  look(n: Extract<Node, { t: 'look' }>, set: Set<number>): Out {
    if (n.ahead) {
      const b = this.gen(n.body, false, set);
      return { text: `(?${n.neg ? '!' : '='}${b.text})`, prec: 'atom', need: b.need };
    }
    const body = n.body;
    if (this.crossJs) {
      const loose = some(body, (x) => x.t === 'backref' || x.t === 'cond' || (x.t === 'atomic' && canBacktrack(x.body)) || (x.t === 'quant' && x.kind === 'possessive' && canBacktrack({ ...x, kind: 'greedy' })) || (x.t === 'quant' && hasCapture(x.body)));
      const uneven = hasCapture(body) && some(body, (x) => len(x).min !== len(x).max);
      if (loose || uneven)
        this.note('cannot', 'lookbehind-direction', 'JavaScript matches lookbehinds from right to left and the others from left to right. With groups, backreferences or atomic parts inside, the results would not be the same.');
    }
    const open = `(?<${n.neg ? '!' : '='}`;
    const make = (b: Out): Out => ({ text: `${open}${b.text})`, prec: 'atom', need: b.need });
    if (this.js) return make(this.gen(body, false, set));

    const groups = this.bodies;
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
        this.note('cannot', 'lookbehind-width', 'Python needs every lookbehind to have a fixed length, and this one can vary. The third-party "regex" module allows it.');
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
    if (this.crossJs && mayPreferEmpty(parsed.node))
      this.note('differs', 'empty-matches', `Only when you look for all matches: after an empty match, JavaScript moves on one character, while ${this.src === 'js' ? NAMES[this.target] : NAMES[this.src]} first tries for a longer match at the same place. The first match is not affected by this.`, { pattern: '|a', flags: this.src === 'pcre2' ? 'u' : '', input: 'a' });
    if (parsed.sticky && this.py)
      this.note('differs', 'sticky', 'Python has no flag that pins the match to the start position. Call pattern.match(text, pos) instead of search(), and do not use finditer().', { pattern: 'a', flags: this.src === 'js' ? 'uy' : 'uA', input: 'ba' });
  }
}

const flipCase = (s: string): string => s[0] + (s[1] === s[1]!.toLowerCase() ? s[1]!.toUpperCase() : s[1]!.toLowerCase()) + s.slice(2);
const samePlan = (a: { inline: string[]; raw: Range[]; apart: string[] }, b: typeof a) => a.inline.join() === b.inline.join() && a.apart.join() === b.apart.join() && String(a.raw) === String(b.raw);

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

const smallProps = new Map<string, Range[] | null>();
const smallProp = (_: string, it: Extract<SetItem, { t: 'prop' }>): Range[] | null => {
  const key = jsPropName(it.prop);
  let r = smallProps.get(key);
  if (r === undefined) {
    const re = propRegex(it.prop);
    const out: Range[] = [];
    if (re)
      for (let c = 0; c <= MAX_CP && out.length <= 40; c++) {
        if (!re.test(ch(c))) continue;
        const last = out[out.length - 1];
        if (last && last[1] === c - 1) last[1] = c;
        else out.push([c, c]);
      }
    r = re && out.length > 0 && out.length <= 40 ? out : null;
    smallProps.set(key, r);
  }
  return r;
};

/** Tries both flag choices for the target and keeps the one with the fewest problems. */
export const generate = (parsed: Parsed, target: Flavour, only?: boolean): Generated => {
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
