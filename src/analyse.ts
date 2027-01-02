/** Questions about a pattern tree that the converter needs answered. */
import { type Node, type Parsed, type SetItem, children, some, walk } from './ast.ts';

export type Len = { min: number; max: number };

export type LenOptions = {
  /** Bodies of the capture groups, to give a backreference the length of its group. */
  groups?: Map<number, Node>;
  /** Count UTF-8 bytes, as PCRE2 does without UTF mode. */
  bytes?: boolean;
  /** PCRE2 calls any unlimited repeat unlimited, even `(?:a+){0}` and `(?:)*`. */
  pcre?: boolean;
};

/** Match length in characters. Without `groups`, backreferences count as anything. */
export const len = (n: Node, o: LenOptions = {}): Len => {
  switch (n.t) {
    case 'char':
      return o.bytes && n.cp > 127 ? fixed(n.cp < 0x800 ? 2 : n.cp < 0x10000 ? 3 : 4) : fixed(1);
    case 'set':
    case 'dot':
      return fixed(1);
    case 'group':
    case 'atomic':
      return len(n.body, o);
    case 'quant': {
      const b = len(n.body, o);
      if (o.pcre && (b.max === Infinity || n.max === Infinity)) return { min: b.min * n.min, max: Infinity };
      return { min: b.min * n.min, max: b.max === 0 || n.max === 0 ? 0 : b.max * n.max };
    }
    case 'grapheme':
      return { min: 1, max: Infinity };
    case 'call':
    case 'backref': {
      const body = o.groups?.get(n.n);
      if (!body) return { min: 0, max: Infinity };
      const groups = new Map(o.groups);
      groups.delete(n.n); // a group that refers to itself has no known length
      return len(body, { ...o, groups });
    }
    case 'cond':
      return either([n.yes, n.no], o);
    case 'alt':
      return either(n.items, o);
    case 'seq':
      return n.items.map((x) => len(x, o)).reduce((a, b) => ({ min: a.min + b.min, max: a.max + b.max }), fixed(0));
    default:
      return fixed(0);
  }
};
const fixed = (n: number): Len => ({ min: n, max: n });
const either = (ns: Node[], o: LenOptions): Len => {
  const ls = ns.map((n) => len(n, o));
  return { min: Math.min(...ls.map((l) => l.min)), max: Math.max(...ls.map((l) => l.max)) };
};

export const groupBodies = (root: Node): Map<number, Node> => {
  const out = new Map<number, Node>();
  walk(root, (n) => { if (n.t === 'group' && !out.has(n.n)) out.set(n.n, n.body); });
  return out;
};

/** Groups (0 is the whole pattern) that can end up calling themselves before any text is used up. Such a pattern has no end. */
export const callsItself = (root: Node): boolean => {
  const groups = groupBodies(root).set(0, root);
  /** Calls that can be reached without using up text. */
  const first = (n: Node): number[] => {
    if (n.t === 'call') return [n.n];
    if (n.t === 'quant' && n.max === 0) return [];
    if (n.t !== 'seq') return children(n).flatMap(first);
    const out: number[] = [];
    for (const x of n.items) {
      out.push(...first(x));
      if (len(x, { groups }).min > 0) break;
    }
    return out;
  };
  const next = new Map([...groups].map(([g, body]) => [g, first(body)]));
  return [...groups.keys()].some((g) => {
    const seen = new Set<number>();
    const todo = [...next.get(g)!];
    while (todo.length) {
      const x = todo.pop()!;
      if (x === g) return true;
      if (!seen.has(x)) todo.push(...(next.get(x) ?? []));
      seen.add(x);
    }
    return false;
  });
};

/** Why PCRE2 would reject this lookbehind body, or null. Each top-level alternative is judged by itself. */
export const pcreLookbehindError = (body: Node, groups: Map<number, Node>, bytes: boolean): string | null => {
  const ls = (body.t === 'alt' ? body.items : [body]).map((x) => len(x, { groups, bytes, pcre: true }));
  if (ls.some((l) => l.max === Infinity)) return 'PCRE2 does not allow a lookbehind of unlimited length';
  if (ls.some((l) => l.max > 65535)) return 'PCRE2 does not allow a lookbehind longer than 65535 characters';
  if (ls.some((l) => l.min !== l.max && l.max > 255)) return 'PCRE2 limits a lookbehind of varying length to 255 characters by default';
  return null;
};

export const nullable = (n: Node): boolean => len(n).min === 0;
export const hasCapture = (n: Node): boolean => some(n, (x) => x.t === 'group');

/** Capture groups that have always taken part once `n` has matched. */
export const alwaysSet = (n: Node): Set<number> => {
  switch (n.t) {
    case 'group':
      return new Set([n.n, ...alwaysSet(n.body)]);
    case 'atomic':
      return alwaysSet(n.body);
    case 'look':
      return n.neg ? new Set() : alwaysSet(n.body);
    case 'quant':
      return n.min > 0 ? alwaysSet(n.body) : new Set();
    case 'seq':
      return new Set(n.items.flatMap((x) => [...alwaysSet(x)]));
    case 'alt':
    case 'cond': {
      const [first, ...rest] = children(n).map(alwaysSet);
      return new Set([...first!].filter((g) => rest.every((r) => r.has(g))));
    }
    default:
      return new Set();
  }
};

export const captures = (n: Node): number[] => (n.t === 'group' ? [n.n] : []).concat(children(n).flatMap(captures));

/**
 * True when the pattern may choose an empty match even though a longer one is
 * possible at the same place, as in `a??` or `|a`.
 */
export const mayPreferEmpty = (n: Node): boolean => {
  if (!nullable(n)) return false;
  switch (n.t) {
    case 'quant':
      if (n.max === 0 || len(n.body).max === 0) return false;
      return n.kind === 'lazy' || (nullable(n.body) && mayPreferEmpty(n.body));
    case 'alt':
      return n.items.some((x, i) => nullable(x) && (mayPreferEmpty(x) || i < n.items.length - 1));
    case 'cond':
    case 'call':
      return true;
    case 'seq':
      return n.items.some(mayPreferEmpty);
    case 'group':
    case 'atomic':
      return mayPreferEmpty(n.body);
    default:
      return false;
  }
};

/** Could this match at the same place in more than one way? */
export const canBacktrack = (n: Node): boolean => {
  if (n.t === 'alt' || n.t === 'cond' || n.t === 'call') return true;
  if (n.t === 'quant' && n.min !== n.max) return true;
  if (n.t === 'look' || n.t === 'atomic') return false;
  return children(n).some(canBacktrack);
};

/** What letters a piece of matched text can contain. */
export const textKind = (n: Node): 'caseless' | 'ascii' | 'any' => {
  const letter = (cp: number) => (cp >= 128 ? 'any' : /[a-z]/i.test(String.fromCharCode(cp)) ? 'ascii' : 'caseless');
  let worst: 'caseless' | 'ascii' | 'any' = 'caseless';
  const add = (k: typeof worst) => {
    if (k === 'any' || (k === 'ascii' && worst === 'caseless')) worst = k;
  };
  const visit = (x: Node): void => {
    if (x.t === 'char') add(letter(x.cp));
    else if (x.t === 'dot' || x.t === 'backref' || x.t === 'call' || x.t === 'grapheme') add('any');
    else if (x.t === 'set') {
      if (x.neg) add('any');
      for (const it of x.items) {
        if (it.t === 'range') {
          if (it.hi >= 128) add('any');
          else for (let c = it.lo; c <= it.hi; c++) add(letter(c));
        } else if (it.t === 'esc' && !it.neg) {
          if (it.k === 'w') add(it.mode === 'ascii' ? 'ascii' : 'any');
        } else add('any');
      }
    } else if (x.t !== 'look') children(x).forEach(visit);
  };
  visit(n);
  return worst;
};

/** Whether the group is repeated itself, as in (a)*, and not a (?:...) around it. */
export const repeatsGroup = (n: Extract<Node, { t: 'quant' }>): boolean => n.body.t === 'group' && n.span?.[0] === n.body.span?.[0];

/** Java repeats a group like this in a quicker way, which does not record an extra pass that matches nothing: in ()*a the group stays unset. */
export const emptyPassUnset = (n: Extract<Node, { t: 'quant' }>, inJava: boolean): boolean =>
  (!inJava || repeatsGroup(n)) && n.kind === 'greedy' && n.max > 1 && n.max > n.min && n.body.t === 'group' && nullable(n.body) && !some(n.body, (x) => x.t === 'alt' || x.t === 'cond' || (x.t === 'quant' && x.min !== x.max));

/**
 * Java reads a lookbehind in UTF-16 units unless the pattern text has a character
 * outside the BMP after it. That goes unnoticed when nothing in the lookbehind can
 * match such a character, or when it is one "anything but" class: the second half
 * of the pair then stands in for the whole character.
 */
export const astralSafe = (body: Node): boolean => {
  const bmpItem = (x: SetItem) => (x.t === 'range' ? x.hi <= 0xffff : x.t === 'esc' ? !x.neg && (x.mode === 'ascii' || x.k === 'h' || x.k === 'v') : false);
  const one = body.t === 'group' ? body.body : body;
  if (one.t === 'dot' || (one.t === 'set' && one.neg && one.items.every(bmpItem) && !one.items.some((x) => x.t === 'range' && x.hi >= 0xd800 && x.lo <= 0xdfff))) return true;
  return !some(body, (n) => n.t === 'dot' || n.t === 'backref' || (n.t === 'char' && n.cp > 0xffff) || (n.t === 'set' && (n.neg || !n.items.every(bmpItem))));
};

/** Whether a lookbehind of this Java pattern can start in the middle of an emoji. */
export const halfBehind = (parsed: Parsed): boolean =>
  some(parsed.node, (n) => n.t === 'look' && !n.ahead && !astralSafe(n.body) && (parsed.lastAstral ?? -1) < (n.at ?? n.span?.[0] ?? 0));
