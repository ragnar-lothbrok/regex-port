/** Questions about a pattern tree that the converter needs answered. */
import { type Node, children, some } from './ast.ts';

export type Len = { min: number; max: number };

/** Match length in characters. Backreferences count as anything. */
export const len = (n: Node): Len => {
  switch (n.t) {
    case 'char':
    case 'set':
    case 'dot':
      return { min: 1, max: 1 };
    case 'group':
    case 'atomic':
      return len(n.body);
    case 'quant': {
      const b = len(n.body);
      return { min: b.min * n.min, max: b.max === 0 || n.max === 0 ? 0 : b.max * n.max };
    }
    case 'backref':
      return { min: 0, max: Infinity };
    case 'cond':
      return either([n.yes, n.no]);
    case 'alt':
      return either(n.items);
    case 'seq':
      return n.items.map(len).reduce((a, b) => ({ min: a.min + b.min, max: a.max + b.max }), { min: 0, max: 0 });
    default:
      return { min: 0, max: 0 };
  }
};
const either = (ns: Node[]): Len => {
  const ls = ns.map(len);
  return { min: Math.min(...ls.map((l) => l.min)), max: Math.max(...ls.map((l) => l.max)) };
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
  if (n.t === 'alt' || n.t === 'cond') return true;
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
    else if (x.t === 'dot' || x.t === 'backref') add('any');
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
