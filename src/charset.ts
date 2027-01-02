/** Character sets, shorthand classes and case folding for each flavour. */
import type { EscKind, EscMode, Fold, Prop, SetItem } from './ast.ts';

export type Range = [number, number];

export const MAX_CP = 0x10ffff;
const str = (cp: number) => String.fromCodePoint(cp);

/** Sort and merge ranges. */
export const normalise = (ranges: Range[]): Range[] => {
  const out: Range[] = [];
  for (const [lo, hi] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
};

export const complement = (ranges: Range[]): Range[] => {
  const out: Range[] = [];
  let next = 0;
  for (const [lo, hi] of normalise(ranges)) {
    if (lo > next) out.push([next, lo - 1]);
    next = hi + 1;
  }
  if (next <= MAX_CP) out.push([next, MAX_CP]);
  return out;
};

export const inRanges = (ranges: readonly Range[], cp: number): boolean => ranges.some(([lo, hi]) => cp >= lo && cp <= hi);

const DIGIT: Range[] = [[0x30, 0x39]];
const WORD: Range[] = [[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]];
const SPACE_COMMON: Range[] = [[0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]];

/**
 * What a shorthand matches, as ranges plus general categories (and, for the regex module, the property Alphabetic). The lists were
 * checked against every code point in Node, Python and PCRE2 (see test/engines).
 */
export const escContents = (k: EscKind, mode: EscMode): { ranges: Range[]; gcs: string[] } => {
  switch (k) {
    case 'd':
      return mode === 'ascii' ? { ranges: DIGIT, gcs: [] } : { ranges: [], gcs: ['Nd'] };
    case 'w':
      if (mode === 'ascii') return { ranges: WORD, gcs: [] };
      if (mode === 'jsiu') return { ranges: [...WORD, [0x17f, 0x17f], [0x212a, 0x212a]], gcs: [] };
      if (mode === 'pcre') return { ranges: [], gcs: ['L', 'N', 'Mn', 'Pc'] };
      if (mode === 'pyregex') return { ranges: [[0x200c, 0x200d]], gcs: ['Alphabetic', 'M', 'Nd', 'Pc'] };
      return { ranges: [[0x5f, 0x5f]], gcs: ['L', 'N'] };
    case 's':
      if (mode === 'ascii') return { ranges: [[9, 13], [0x20, 0x20]], gcs: [] };
      if (mode === 'js') return { ranges: [[9, 13], [0x20, 0x20], [0xa0, 0xa0], ...SPACE_COMMON, [0xfeff, 0xfeff]], gcs: [] };
      if (mode === 'py') return { ranges: [[9, 13], [0x1c, 0x20], [0x85, 0x85], [0xa0, 0xa0], ...SPACE_COMMON], gcs: [] };
      if (mode === 'pyregex') return { ranges: [[9, 13], [0x20, 0x20], [0x85, 0x85], [0xa0, 0xa0], ...SPACE_COMMON], gcs: [] };
      return { ranges: [[9, 13], [0x20, 0x20], [0x85, 0x85], [0xa0, 0xa0], [0x180e, 0x180e], ...SPACE_COMMON], gcs: [] };
    case 'h':
      return { ranges: [[9, 9], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x180e, 0x180e], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]], gcs: [] };
    case 'v':
      return { ranges: [[10, 13], [0x85, 0x85], [0x2028, 0x2029]], gcs: [] };
  }
};

export const jsPropName = (p: Prop): string =>
  p.kind === 'gc' || p.kind === 'bin' ? p.value : `${p.kind === 'sc' ? 'Script' : 'Script_Extensions'}=${p.value}`;

const propCache = new Map<string, RegExp | null>();
export const propRegex = (p: Prop): RegExp | null => {
  const key = jsPropName(p);
  let re = propCache.get(key);
  if (re === undefined) {
    try {
      re = new RegExp(`^\\p{${key}}$`, 'u');
    } catch {
      re = null;
    }
    propCache.set(key, re);
  }
  return re;
};

const gc = (value: string): RegExp => propRegex({ kind: 'gc', value })!;

export const itemMatches = (item: SetItem, cp: number): boolean => {
  if (item.t === 'range') return cp >= item.lo && cp <= item.hi;
  if (item.t === 'ranges') return inRanges(item.ranges, cp) !== item.neg;
  if (item.t === 'prop') return !!propRegex(item.prop)?.test(str(cp)) !== item.neg;
  const { ranges, gcs } = escContents(item.k, item.mode);
  return (inRanges(ranges, cp) || gcs.some((g) => gc(g).test(str(cp)))) !== item.neg;
};

// --- Case folding ---------------------------------------------------------

/** Canonicalize() from the ECMAScript spec for patterns without the u flag. */
const legacyUpper = (cp: number): number => {
  if (cp > 0xffff) return cp;
  const up = str(cp).toUpperCase();
  if (up.length !== 1) return cp;
  const u = up.charCodeAt(0);
  return cp >= 128 && u < 128 ? cp : u;
};

const simpleLower = (cp: number): number => {
  const s = str(cp).toLowerCase();
  return s.length === str(s.codePointAt(0)!).length ? s.codePointAt(0)! : cp;
};

let lowMap: Map<number, number[]> | null = null;
let legacyMap: Map<number, number[]> | null = null;
let uniMap: Map<number, number[]> | null = null;
let javaMap: Map<number, number[]> | null = null;

const groupBy = (cps: Iterable<number>, key: (cp: number) => number): Map<number, number[]> => {
  const groups = new Map<number, number[]>();
  for (const cp of cps) {
    const k = key(cp);
    const g = groups.get(k);
    if (g) g.push(cp);
    else groups.set(k, [cp]);
  }
  const out = new Map<number, number[]>();
  for (const g of groups.values()) if (g.length > 1) for (const cp of g) out.set(cp, g);
  return out;
};

let cased: number[] | null = null;
/** Every character that has more than one case. */
export const casedCodePoints = (): number[] => (cased ??= findCased());
const findCased = (): number[] => {
  const re = /^[\p{Changes_When_Casemapped}\p{Changes_When_Casefolded}]$/u;
  const out: number[] = [];
  for (let cp = 0; cp < 0x1f000; cp++) if ((cp < 0xd800 || cp > 0xdfff) && re.test(str(cp))) out.push(cp);
  return out;
};

const buildUni = (): Map<number, number[]> => {
  const cased = casedCodePoints();
  // Union characters linked by any single-character case mapping, then let the
  // engine's own /iu matching decide which of them really are equal.
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let p = x;
    while ((parent.get(p) ?? p) !== p) p = parent.get(p)!;
    return p;
  };
  const one = (s: string): number | null => (s.length === str(s.codePointAt(0)!).length ? s.codePointAt(0)! : null);
  for (const cp of cased) {
    for (const s of [str(cp).toLowerCase(), str(cp).toUpperCase(), str(cp).toUpperCase().toLowerCase()]) {
      const o = one(s);
      if (o !== null && o !== cp) parent.set(find(cp), find(o));
    }
  }
  // Pairs that the mappings above do not link: sharp s, and a few Greek letters.
  for (const [a, b] of [[0xdf, 0x1e9e], [0x390, 0x1fd3], [0x3b0, 0x1fe3], [0xfb05, 0xfb06]] as const) parent.set(find(a), find(b));
  const loose = groupBy(new Set([...cased, ...parent.keys(), 0xdf, 0x1e9e]), find);
  const out = new Map<number, number[]>();
  for (const [cp, group] of loose) {
    const re = new RegExp(`^\\u{${cp.toString(16)}}$`, 'iu');
    const equal = group.filter((c) => re.test(str(c)));
    if (equal.length > 1) out.set(cp, equal);
  }
  return out;
};

const TURKISH_I = [0x49, 0x69, 0x130, 0x131];

/** Every character that matches `cp` when ignoring case, including `cp`. */
export const variants = (cp: number, fold: Fold): readonly number[] => {
  const lower = cp | 0x20;
  const letter = cp < 128 && lower >= 0x61 && lower <= 0x7a;
  if (fold === 'ascii') return letter ? [lower - 0x20, lower] : [cp];
  if (fold === 'pylow') {
    lowMap ??= groupBy(Array.from({ length: 0x1f000 }, (_, i) => i).filter((c) => c < 0xd800 || c > 0xdfff), (c) => (c === 0x130 ? 0x69 : simpleLower(c)));
    return lowMap.get(cp) ?? [cp];
  }
  if (fold === 'java') {
    // Character.toLowerCase(Character.toUpperCase(c)), one character at a time.
    javaMap ??= (() => {
      const cased = casedCodePoints();
      const upper = new Map(cased.flatMap((c): [number, number][] => (simpleLower(c) !== c ? [[simpleLower(c), c]] : [])));
      const up = (c: number): number => {
        const s = str(c).toUpperCase();
        const first = s.codePointAt(0)!;
        // A longer upper case has no single-character form, except in Greek, where one letter has both marks.
        return s.length === str(first).length ? first : s.length > 1 && (c & 0xff00) === 0x1f00 ? (upper.get(c) ?? c) : c;
      };
      return groupBy(cased, (c) => (up(c) === 0x130 ? 0x69 : simpleLower(up(c))));
    })();
    return javaMap.get(cp) ?? [cp];
  }
  if (fold === 'py' && TURKISH_I.includes(cp)) return TURKISH_I;
  // The regex module pairs dotted capital I with i and dotless i with I, but not all four with each other.
  if (fold === 'pyregex' && TURKISH_I.includes(cp)) return { 0x49: [0x49, 0x69, 0x131], 0x69: [0x49, 0x69, 0x130], 0x130: [0x69, 0x130], 0x131: [0x49, 0x131] }[cp]!;
  if (letter) {
    if (fold !== 'js' && lower === 0x6b) return [0x4b, 0x6b, 0x212a];
    if (fold !== 'js' && lower === 0x73) return [0x53, 0x73, 0x17f];
    return [lower - 0x20, lower];
  }
  if (cp < 128) return [cp];
  if (fold === 'js') {
    legacyMap ??= groupBy(Array.from({ length: 0x10000 }, (_, i) => i).filter((c) => c < 0xd800 || c > 0xdfff), legacyUpper);
    return legacyMap.get(cp) ?? [cp];
  }
  uniMap ??= buildUni();
  return uniMap.get(cp) ?? [cp];
};

/** Add every case variant of the characters in `ranges`. */
export const closeOver = (ranges: Range[], fold: Fold): Range[] => {
  const base = normalise(ranges);
  if (base.every(([, hi]) => hi < 128) || fold === 'ascii') {
    const extra: Range[] = [];
    for (const [lo, hi] of base) for (let c = lo; c <= Math.min(hi, 127); c++) for (const v of variants(c, fold)) extra.push([v, v]);
    return normalise([...base, ...extra]);
  }
  variants(0x100, fold); // make sure the map is built
  const map = fold === 'js' ? legacyMap! : fold === 'java' ? javaMap! : uniMap!;
  const extra: Range[] = [];
  for (const [cp, group] of map) if (inRanges(base, cp)) for (const v of group) extra.push([v, v]);
  for (const cp of [0x49, 0x69, 0x4b, 0x6b, 0x53, 0x73, 0x130, 0x131, 0x17f, 0x212a])
    if (inRanges(base, cp)) for (const v of variants(cp, fold)) extra.push([v, v]);
  return normalise([...base, ...extra]);
};

const caseExtra = new Map<string, Range[]>();
/** Characters that do not have the property (or do, for a negated one) while another case of them does: the micro sign for \p{Greek}. */
export const otherCases = (prop: Prop, neg: boolean, fold: Fold): Range[] => {
  const key = `${fold} ${neg} ${prop.kind} ${prop.value}`;
  let out = caseExtra.get(key);
  if (!out) {
    const re = propRegex(prop);
    const has = (c: number) => re!.test(str(c)) !== neg;
    out = re ? normalise(casedCodePoints().filter((c) => !has(c) && variants(c, fold).some(has)).map((c): Range => [c, c])) : [];
    caseExtra.set(key, out);
  }
  return out;
};

/** The first code point that is in exactly one of the two sets. */
export const firstDifference = (a: Range[], b: Range[]): number | null => {
  const only = (x: Range[], y: Range[]): number | null => {
    const gaps = complement(y);
    let best: number | null = null;
    for (const [lo, hi] of x)
      for (const [glo, ghi] of gaps) {
        const s = Math.max(lo, glo);
        if (s <= Math.min(hi, ghi) && (best === null || s < best)) best = s;
      }
    return best;
  };
  const p = only(normalise(a), b);
  const q = only(normalise(b), a);
  return p === null ? q : q === null ? p : Math.min(p, q);
};
