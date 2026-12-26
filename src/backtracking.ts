/** Backtracking warnings, using recheck (MIT) by TSUYUSATO Kitsune. */
import type { Flavour } from './ast.ts';
import { convert } from './index.ts';

export type BacktrackingReport =
  | { status: 'ok' }
  | { status: 'warning'; growth: 'exponential' | 'polynomial'; degree?: number; attack: string }
  | { status: 'unknown'; reason: string };

/**
 * recheck understands JavaScript patterns only, so other flavours are
 * converted first. Treat the answer as a warning, not a guarantee.
 */
export const checkBacktracking = async (pattern: string, flags: string, from: Flavour, timeout = 3000): Promise<BacktrackingReport> => {
  const js = convert(pattern, { from, to: 'js', flags, examples: false });
  if (js.pattern === null) return { status: 'unknown', reason: 'The checker reads JavaScript patterns only, and this one cannot be written in JavaScript.' };
  const { checkSync } = await import('recheck/lib/browser');
  const r = checkSync(js.pattern, js.flags.replace(/[vd]/g, ''), { timeout });
  if (r.status === 'safe') return { status: 'ok' };
  if (r.status === 'unknown') return { status: 'unknown', reason: r.error.kind === 'timeout' ? 'The checker ran out of time.' : 'The checker does not support part of this pattern.' };
  const c = r.complexity;
  return { status: 'warning', growth: c.type === 'exponential' ? 'exponential' : 'polynomial', ...(c.type === 'polynomial' ? { degree: c.degree } : {}), attack: r.attack.pattern };
};
