/** Everything that could run for a long time happens here, so the page can stop it. */
import { checkBacktracking } from '../src/backtracking.ts';
import { type Flavour, type Match, RegexSyntaxError, StepLimit, type Target, convert, parse, simulate } from '../src/index.ts';

export type Request =
  | { kind: 'convert'; pattern: string; flags: string; from: Flavour; to: Target; replacement?: string }
  | { kind: 'match'; pattern: string; flags: string; flavour: Flavour; text: string }
  | { kind: 'check'; pattern: string; flags: string; from: Flavour };

const MAX = 1000;

const native = (pattern: string, flags: string, text: string): Match[] => {
  const re = new RegExp(pattern, `${flags.replace(/[gd]/g, '')}gd`);
  const out: Match[] = [];
  for (const m of text.matchAll(re)) {
    out.push([...m.indices!].map((s) => s ?? null));
    if (out.length >= MAX) break;
  }
  return out;
};

const handle = (r: Request): unknown => {
  switch (r.kind) {
    case 'convert':
      return convert(r.pattern, { from: r.from, to: r.to, flags: r.flags, ...(r.replacement === undefined ? {} : { replacement: r.replacement }) });
    case 'match':
      return r.flavour === 'js' ? native(r.pattern, r.flags, r.text) : simulate(parse(r.pattern, r.flags, r.flavour), r.text, { limit: 5_000_000 });
    case 'check':
      return checkBacktracking(r.pattern, r.flags, r.from);
  }
};

self.onmessage = async (e: MessageEvent<{ id: number; request: Request }>) => {
  const { id, request } = e.data;
  try {
    self.postMessage({ id, ok: true, value: await handle(request) });
  } catch (err) {
    const x = err as Error;
    self.postMessage({ id, ok: false, error: x instanceof StepLimit ? 'Stopped: this needs too many steps.' : x.message, index: x instanceof RegexSyntaxError ? x.index : undefined });
  }
};
self.postMessage({ id: 0 });
