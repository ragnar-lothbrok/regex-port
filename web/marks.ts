import type { NoteKind, Span } from '../src/ast.ts';

/** A piece of the source pattern, the worst kind of note on it, and the numbers of the notes that start here. */
export type Piece = { text: string; kind: NoteKind | null; starts: number[] };
const RANK: NoteKind[] = ['safe', 'differs', 'cannot'];

/** Cut a pattern at the edges of its notes, so that each piece can be marked. Note numbers count from 1. */
export const pieces = (pattern: string, notes: { kind: NoteKind; spans?: Span[] }[]): Piece[] => {
  const spans = notes.flatMap((n, i) => (n.spans ?? []).map(([start, end], k) => ({ start, end, kind: n.kind, number: k === 0 ? i + 1 : 0 })));
  const cuts = [...new Set([0, pattern.length, ...spans.flatMap((s) => [s.start, s.end])])].filter((x) => x >= 0 && x <= pattern.length).sort((a, b) => a - b);
  return cuts.slice(0, -1).map((at, i) => {
    const end = cuts[i + 1]!;
    const over = spans.filter((s) => s.start <= at && s.end >= end);
    return {
      text: pattern.slice(at, end),
      kind: over.reduce<NoteKind | null>((worst, s) => (worst === null || RANK.indexOf(s.kind) > RANK.indexOf(worst) ? s.kind : worst), null),
      starts: over.filter((s) => s.start === at && s.number).map((s) => s.number),
    };
  });
};

/** What the large stamp on the right page says. */
export const verdict = (notes: { kind: NoteKind }[], converted: boolean): { kind: NoteKind; text: string } => {
  if (!converted) return { kind: 'cannot', text: 'No equivalent' };
  if (notes.some((n) => n.kind !== 'safe')) return { kind: 'differs', text: 'Meaning changes' };
  return { kind: 'safe', text: notes.length ? 'Reworded, same meaning' : 'Same meaning' };
};
