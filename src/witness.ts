/** Searches for a short input on which two parsed patterns disagree. */
import { groupBodies } from './analyse.ts';
import { type Node, type Parsed } from './ast.ts';
import { itemMatches, variants } from './charset.ts';
import { staleGroups } from './generate.ts';
import { type Match, simulate } from './simulate.ts';

/** Small deterministic random generator, so results are repeatable. */
export const random = (seed: number): (() => number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const POOL = [...'ab1_- .,xXkK\n\r\té٣ßſ\u212Aİıµμ😀\u{1D400}\u0301\u2028\u00a0\ufeff\u0085\u001c'].map((c) => c.codePointAt(0)!);

/** A string that is likely to match, or nearly match, the pattern. */
export const sample = (root: Node, rnd: () => number): string => {
  const groups = new Map<number, string>();
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const bodies = groupBodies(root);
  let depth = 0;
  const go = (n: Node): string => {
    switch (n.t) {
      case 'char':
        return String.fromCodePoint(n.i ? pick(variants(n.cp, n.i)) : n.cp);
      case 'dot':
        return String.fromCodePoint(pick(POOL));
      case 'set': {
        const ok = (cp: number) => n.items.some((it) => itemMatches(it, cp)) !== n.neg;
        const ranges = n.items.filter((it) => it.t === 'range');
        if (!n.neg && ranges.length && rnd() < 0.7) {
          const r = pick(ranges);
          const cp = r.lo + Math.floor(rnd() * Math.min(r.hi - r.lo + 1, 200));
          return cp >= 0xd800 && cp <= 0xdfff ? '' : String.fromCodePoint(cp);
        }
        const hits = POOL.filter(ok);
        return hits.length ? String.fromCodePoint(pick(hits)) : '';
      }
      case 'group': {
        const s = go(n.body);
        groups.set(n.n, s);
        return s;
      }
      case 'atomic':
        return go(n.body);
      case 'look':
        return !n.neg && rnd() < 0.3 ? go(n.body) : '';
      case 'quant': {
        const most = Math.min(n.max, n.min + 3);
        const count = Math.min(n.min + Math.floor(rnd() * (most - n.min + 1)), 40);
        let s = '';
        for (let i = 0; i < count; i++) s += go(n.body);
        return s;
      }
      case 'backref':
        return groups.get(n.n) ?? '';
      case 'cond':
        return go(rnd() < 0.5 ? n.yes : n.no);
      case 'call': {
        if (depth > 3) return '';
        depth++;
        const s = go(bodies.get(n.n) ?? root);
        depth--;
        return s;
      }
      case 'grapheme':
        return pick(['e\u0301', '\r\n', 'a', '\u{1F469}\u200d\u{1F467}', '\u{1F1EE}\u{1F1F3}']);
      case 'seq':
        return n.items.map(go).join('');
      case 'alt':
        return go(pick(n.items));
      default:
        return '';
    }
  };
  let s = [...go(root)];
  const edits = Math.floor(rnd() * 3);
  for (let i = 0; i < edits; i++) {
    const at = Math.floor(rnd() * (s.length + 1));
    const c = String.fromCodePoint(pick(POOL));
    if (rnd() < 0.5) s.splice(at, 0, c);
    else s.splice(at, 1, ...(rnd() < 0.5 ? [c] : []));
  }
  if (rnd() < 0.15) s = [...s, '\n'];
  return s.join('');
};

/** Rewrite target matches so that groups line up with the source numbering. */
export const align = (matches: Match[], groups: number[]): Match[] => matches.map((m) => groups.map((g) => m[g] ?? null));

export const findWitness = (source: Parsed, target: Parsed, groups: number[]): { input: string; source: Match[]; target: Match[] } | null => {
  // The simulator does not know what Java leaves in such a group.
  if ([source, target].some((p) => p.flavour === 'java' && staleGroups(p.node, true).length > 0)) return null;
  const rnd = random(7);
  let best: { input: string; source: Match[]; target: Match[] } | null = null;
  const started = Date.now();
  for (let i = 0; i < 1500 && Date.now() - started < 250; i++) {
    const input = sample(i % 4 === 3 ? target.node : source.node, rnd).slice(0, 60);
    if (best && input.length >= best.input.length) continue;
    try {
      const a = simulate(source, input, { limit: 4000 });
      const b = align(simulate(target, input, { limit: 4000 }), groups);
      if (JSON.stringify(a) !== JSON.stringify(b)) best = { input, source: a, target: b };
    } catch {
      // Too much work for this input; try another.
    }
  }
  return best;
};
