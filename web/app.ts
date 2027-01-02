import { canRead } from '../src/ast.ts';
import type { BacktrackingReport } from '../src/backtracking.ts';
import type { Conversion, Flavour, Match, Note, Target } from '../src/index.ts';
import { FLAG_HELP } from '../src/parse.ts';
import { pieces, verdict as overall } from './marks.ts';
import type { Request } from './worker.ts';

const NAMES: Record<Target, string> = { js: 'JavaScript', python: 'Python re', pcre2: 'PCRE2', java: 'Java', pyregex: 'Python regex module' };
/** The regex module can be written but not read, so it is offered as a target only. */
const TARGETS = Object.keys(NAMES) as Target[];
const FLAVOURS = TARGETS.filter(canRead);
const FLAGS: Record<Flavour, [string, string][]> = {
  js: [['i', 'ignore case'], ['m', 'multiline'], ['s', 'dot matches all'], ['u', 'unicode'], ['v', 'unicode sets'], ['y', 'sticky']],
  python: [['i', 'IGNORECASE'], ['m', 'MULTILINE'], ['s', 'DOTALL'], ['x', 'VERBOSE'], ['a', 'ASCII']],
  pcre2: [['i', 'caseless'], ['m', 'multiline'], ['s', 'dotall'], ['x', 'extended'], ['u', 'UTF + UCP'], ['D', 'dollar end only'], ['U', 'ungreedy'], ['A', 'anchored']],
  java: [['i', 'CASE_INSENSITIVE'], ['m', 'MULTILINE'], ['s', 'DOTALL'], ['x', 'COMMENTS'], ['u', 'UNICODE_CASE'], ['U', 'UNICODE_CHARACTER_CLASS'], ['d', 'UNIX_LINES']],
};
type State = { from: Flavour; to: Target; pattern: string; flags: string; replacement: string; text: string };

const EXAMPLES: { name: string; state: Partial<State> & Pick<State, 'from' | 'to' | 'pattern'> }[] = [
  { name: '$ and newline', state: { from: 'python', to: 'js', pattern: '^\\w+@example\\.com$', text: 'sam@example.com\n' } },
  { name: 'Dates and \\d', state: { from: 'js', to: 'python', pattern: '(?<y>\\d{4})-(?<m>\\d\\d)', flags: 'u', replacement: '$<m>/$<y>', text: '2026-12 and ٢٠٢٦-١٢' } },
  { name: 'Unset group', state: { from: 'python', to: 'js', pattern: '(")?\\w+\\1', text: '"one" two' } },
  { name: 'Possessive', state: { from: 'pcre2', to: 'js', pattern: '(?>"[^"]*+")\\s*(;)', flags: 'u', text: '"a"; "b" ;' } },
  { name: 'Verbose', state: { from: 'python', to: 'pcre2', pattern: '(\\d+)   # amount\n\\s*\n(kg|lb)  # unit', flags: 'xi', text: '12 KG, 3lb' } },
  { name: 'Lookbehind', state: { from: 'js', to: 'python', pattern: '(?<=\\$|USD )\\d+', flags: 'u', text: '$42 USD 17 €9' } },
  { name: 'Set operations', state: { from: 'js', to: 'pcre2', pattern: '[\\p{L}--[a-z]]+', flags: 'v', text: 'ABC déjà vu' } },
  { name: 'Slow', state: { from: 'js', to: 'python', pattern: '^(a+)+$', flags: 'u', text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab' } },
  { name: 'To Java', state: { from: 'python', to: 'java', pattern: '\\b(?P<word>\\w+)\\s+(?P=word)\\b', flags: 'i', text: 'It is is fine' } },
  { name: 'From Java', state: { from: 'java', to: 'python', pattern: '[a-z&&[^aeiou]]+(?=\\.$)', flags: '', text: 'rhythm. try.' } },
  { name: 'Python regex', state: { from: 'js', to: 'pyregex', pattern: '(?<=\\$\\s?)\\p{Lu}{3}', flags: 'u', text: 'pay $ USD or $EUR' } },
  { name: 'Named parts', state: { from: 'pcre2', to: 'js', pattern: '(?(DEFINE)(?<byte>25[0-5]|2[0-4]\\d|1?\\d?\\d))^(?&byte)(?:\\.(?&byte)){3}$', flags: '', text: '192.168.0.1' } },
  { name: 'Recursion', state: { from: 'pcre2', to: 'python', pattern: '\\((?:[^()]++|(?R))*\\)', flags: 'u', text: '(a(b)c)' } },
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

// --- Workers that can be stopped ---

type Reply<T> = { ok: true; value: T } | { ok: false; error: string; index?: number };
class Runner {
  private worker: Worker | null = null;
  private ready: Promise<void> = Promise.resolve();
  private id = 0;
  private stop: (() => void) | null = null;
  private limit: number;
  constructor(limit: number) { this.limit = limit; }

  private start(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.ready = new Promise((done) => w.addEventListener('message', () => done(), { once: true }));
    return (this.worker = w);
  }
  private kill(): void {
    this.worker?.terminate();
    this.worker = null;
  }
  /** Run one request. A newer request replaces an older one, which then resolves to null. */
  async run<T>(request: Request): Promise<Reply<T> | null> {
    if (this.stop) {
      this.stop();
      this.kill();
    }
    const id = ++this.id;
    const w = this.start();
    await this.ready;
    if (id !== this.id) return null;
    return new Promise((resolve) => {
      const finish = (r: Reply<T> | null) => {
        clearTimeout(timer);
        w.removeEventListener('message', listen);
        this.stop = null;
        resolve(r);
      };
      const listen = (e: MessageEvent<{ id: number } & Reply<T>>) => { if (e.data.id === id) finish(e.data); };
      const timer = setTimeout(() => {
        this.kill();
        finish({ ok: false, error: `Stopped after ${this.limit / 1000} seconds. The pattern backtracks too much on this text.` });
      }, this.limit);
      this.stop = () => finish(null);
      w.addEventListener('message', listen);
      w.postMessage({ id, request });
    });
  }
}
const converter = new Runner(5000);
const matcherA = new Runner(1500);
const matcherB = new Runner(1500);
const checker = new Runner(15000);

// --- State ---

const state: State = { from: 'python', to: 'js', pattern: '', flags: '', replacement: '', text: '' };

const save = () => {
  const q = new URLSearchParams(Object.entries(state).filter(([, v]) => v !== ''));
  history.replaceState(null, '', `#${q}`);
};
const load = (): boolean => {
  const q = new URLSearchParams(location.hash.slice(1));
  if (!q.has('pattern')) return false;
  const f = (k: string, d: Flavour): Flavour => (FLAVOURS.includes(q.get(k) as Flavour) ? (q.get(k) as Flavour) : d);
  Object.assign(state, { from: f('from', 'python'), to: TARGETS.includes(q.get('to') as Target) ? (q.get('to') as Target) : 'js', pattern: q.get('pattern') ?? '', flags: q.get('flags') ?? '', replacement: q.get('replacement') ?? '', text: q.get('text') ?? '' });
  return true;
};

/** Draw the pattern again behind the field, with a numbered stamp on every part a note is about. */
const mark = (notes: Note[]) => {
  $('marks').replaceChildren(
    ...pieces(state.pattern, notes).map((p) => {
      if (!p.kind) return document.createTextNode(p.text);
      const m = el('mark', { className: p.kind }, p.text);
      if (p.starts.length) m.prepend(el('b', { textContent: p.starts.length > 3 ? `${p.starts[0]}–${p.starts.at(-1)}` : p.starts.join(' ') }));
      return m;
    }),
    '\u200b', // keeps the height of a last empty line
  );
  $('sentence').classList.toggle('long', state.pattern.length > 70);
  for (const [i, b] of [...$('examples').children].entries()) b.setAttribute('aria-pressed', String(EXAMPLES[i]!.state.pattern === state.pattern && EXAMPLES[i]!.state.from === state.from && EXAMPLES[i]!.state.to === state.to));
};
const stamp = (kind: string, text: string) => {
  const old = $('verdict-stamp');
  if (old.textContent === text && old.className === `stamp ${kind}`) return;
  old.replaceWith(el('p', { id: 'verdict-stamp', className: `stamp ${kind}`, textContent: text }));
};

const fillForm = () => {
  for (const k of ['from', 'to', 'pattern', 'replacement', 'text'] as const) $<HTMLInputElement>(k).value = state[k];
  const swap = $<HTMLButtonElement>('swap');
  swap.disabled = !canRead(state.to);
  swap.title = swap.disabled ? `${NAMES[state.to]} patterns cannot be read yet, so the direction cannot be swapped` : 'Swap source and target';
  mark([]);
  $('flags').replaceChildren(
    // A flag without a button of its own, from a link or a pasted pattern, gets one while it is on.
    ...[...FLAGS[state.from], ...[...state.flags].filter((f) => !FLAGS[state.from].some(([x]) => x === f)).map((f): [string, string] => [f, FLAG_HELP[state.from][f] ?? 'unknown flag'])].map(([f, name]) => {
      const box = el('input', { type: 'checkbox', value: f, checked: state.flags.includes(f) });
      box.onchange = () => {
        state.flags = box.checked ? state.flags + f : state.flags.replaceAll(f, '');
        const other = state.from === 'js' && box.checked ? ({ u: 'v', v: 'u' } as Record<string, string>)[f] : undefined;
        if (other && state.flags.includes(other)) {
          state.flags = state.flags.replaceAll(other, ''); // JavaScript allows only one of the two
          fillForm();
          document.querySelector<HTMLInputElement>(`#flags input[value="${f}"]`)?.focus();
        }
        update();
      };
      return el('label', { title: name }, box, el('span', {}, el('b', { textContent: f }), ` ${name}`));
    }),
  );
};

// --- Showing text ---

const INVISIBLE: Record<string, string> = { '\n': '↵', '\r': '␍', '\t': '⇥', '\0': '␀', '\b': '␈', '\f': '␌', '\v': '␋' };
const pretty = (s: string): Node[] =>
  [...s].map((c) => {
    const tag = INVISIBLE[c] ?? (/[^\P{C}]|[^\P{Z}]|\p{M}/u.test(c) && c !== ' ' ? `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : null);
    if (tag === null) return document.createTextNode(c);
    const span = el('span', { className: 'inv', textContent: tag });
    if (c === '\n') return el('span', {}, span, '\n');
    return span;
  });
const code = (s: string) => el('code', {}, ...(s === '' ? ['(empty)'] : pretty(s)));

const highlight = (text: string, matches: Match[]): HTMLElement => {
  const pre = el('pre', { className: 'code' });
  let at = 0;
  matches.forEach((m, i) => {
    const [s, e] = m[0]!.map((x) => Math.floor(x)) as [number, number];
    if (s < at) return;
    pre.append(...pretty(text.slice(at, s)));
    pre.append(s === e ? el('mark', { className: 'zero', title: 'empty match' }) : el('mark', { className: i % 2 ? 'b' : '' }, ...pretty(text.slice(s, e))));
    at = e;
  });
  pre.append(...pretty(text.slice(at)));
  return pre;
};

const table = (text: string, matches: Match[]): HTMLElement => {
  const groups = matches[0]!.length - 1;
  const cell = (s: Match[number]) => (s ? el('td', {}, ...(s[0] === s[1] ? [el('span', { className: 'unset', textContent: 'empty' })] : pretty(text.slice(Math.floor(s[0]), Math.floor(s[1]))))) : el('td', {}, el('span', { className: 'unset', textContent: 'not set' })));
  const head = el('tr', {}, el('th', { textContent: 'At' }), el('th', { textContent: 'Match' }), ...Array.from({ length: groups }, (_, i) => el('th', { textContent: `Group ${i + 1}` })));
  const rows = matches.slice(0, 20).map((m) => el('tr', {}, el('td', { className: 'num', textContent: `${Math.floor(m[0]![0])}–${Math.floor(m[0]![1])}` }), ...m.map(cell)));
  return el('div', { className: 'table' }, el('table', {}, el('thead', {}, head), el('tbody', {}, ...rows)));
};

const copyButton = (text: string, main: boolean) => {
  const name = main ? 'Copy code' : 'Copy';
  const b = el('button', { type: 'button', className: main ? 'copy main' : 'copy', textContent: name });
  b.onclick = async () => {
    b.textContent = await navigator.clipboard.writeText(text).then(() => 'Copied', () => 'Not allowed: select and copy');
    setTimeout(() => (b.textContent = name), 1500);
  };
  return b;
};
const block = (title: string, text: string, as = 'code') => el('div', { className: as === 'code' ? '' : 'first' }, el('div', { className: 'out-head' }, el('span', { textContent: title }), copyButton(text, as === 'main')), el('pre', { className: as === 'phrase' ? `phrase${text.length > 70 ? ' long' : ''}` : 'code', textContent: text === '' ? '(empty)' : text }));

// --- Results ---

const TITLES = { safe: 'Rewritten safely', differs: 'Behaves differently', cannot: 'Cannot be converted' };
const slashed = (p: string, f: string, flavour: Target) => (flavour !== 'js' && flavour !== 'pcre2' ? `${p}${f ? `  (flags: ${f})` : ''}` : `/${p}/${f}`);

/** The source pattern with the parts a note is about marked. */
const where = (pattern: string, spans: [number, number][]): HTMLElement => {
  const pre = el('pre', { className: 'code where', title: 'The marked part of your pattern is what this note is about' });
  let at = 0;
  for (const [s, e] of spans) {
    if (s < at) continue;
    pre.append(...pretty(pattern.slice(at, s)), el('mark', {}, ...pretty(pattern.slice(s, e))));
    at = e;
  }
  pre.append(...pretty(pattern.slice(at)));
  return pre;
};

const showNotes = (c: Conversion) => {
  const same = state.from === state.to;
  const nodes: Node[] = c.notes.map((n: Note, i) => {
    const body = el('div', {}, el('p', { textContent: n.message }));
    if (n.spans?.length) body.append(where(state.pattern, n.spans));
    if (n.example) {
      const e = n.example;
      body.append(el('p', { className: 'ex' }, 'On ', code(e.input), ', ', code(slashed(e.pattern, e.flags, state.from)), ` in ${NAMES[state.from]} and `, code(slashed(e.toPattern, e.toFlags, state.to)), ` in ${NAMES[state.to]} give different results.`));
    }
    return el('li', { className: `note ${n.kind}` }, el('span', { className: 'no', textContent: `${i + 1}` }), el('span', { className: `stamp ${n.kind}`, textContent: TITLES[n.kind] }), body);
  });
  if (!nodes.length) nodes.push(el('li', { textContent: state.pattern === '' ? 'Type a pattern on the source page, or open one of the phrases at the top. An empty pattern matches at every position.' : same ? 'Source and target are the same.' : 'Nothing needs explaining: the pattern means the same in both.' }));
  $('notes').replaceChildren(...nodes);
};

const showMatches = async (c: Conversion | null) => {
  const text = state.text;
  const verdict = $('verdict');
  const sides = [$('matches-from'), $('matches-to')];
  verdict.className = 'verdict';
  verdict.replaceChildren();
  if (!c) return void sides.forEach((s) => s.replaceChildren());
  const engine = (f: Target) => (f === 'js' ? "your browser's engine" : canRead(f) ? 'simulated' : 'not run here');
  const jobs = [
    { flavour: state.from, pattern: state.pattern as string | null, flags: state.flags, runner: matcherA },
    { flavour: state.to, pattern: c.pattern, flags: c.flags, runner: matcherB },
  ];
  const replies = await Promise.all(
    jobs.map((j) => {
      if (j.pattern === null) return Promise.resolve({ ok: false, error: 'No converted pattern to run.' } as Reply<Match[]>);
      if (!canRead(j.flavour)) return Promise.resolve({ ok: false, error: `These patterns are not run in the browser. Paste the converted pattern into Python to compare; the notes above say where it can differ.` } as Reply<Match[]>);
      return j.runner.run<Match[]>({ kind: 'match', pattern: j.pattern, flags: j.flags, flavour: j.flavour, text });
    }),
  );
  if (replies.some((r) => r === null)) return;
  replies.forEach((r, i) => {
    const j = jobs[i]!;
    const side = sides[i]!;
    side.replaceChildren(el('h3', { textContent: NAMES[j.flavour] }), el('p', { className: 'engine', textContent: engine(j.flavour) }));
    if (!r!.ok) return void side.append(el('p', { className: !canRead(j.flavour) && j.pattern !== null ? 'soft' : 'error', textContent: r!.error }));
    const ms = r!.value;
    side.append(highlight(text, ms));
    side.append(ms.length ? table(text, ms) : el('p', { className: 'soft', textContent: 'No match.' }));
    if (ms.length > 20) side.append(el('p', { className: 'soft', textContent: `Showing 20 of ${ms.length} matches.` }));
  });
  const [a, b] = replies as [Reply<Match[]>, Reply<Match[]>];
  if (a.ok && b.ok) {
    const lined = b.value.map((m) => c.groups.map((g) => m[g] ?? null));
    const same = JSON.stringify(a.value) === JSON.stringify(lined);
    verdict.classList.add(same ? 'same' : 'diff');
    verdict.append(el('strong', { textContent: same ? 'Same result on this text.' : 'Different results on this text.' }));
  }
  if (c.witness && c.witness.input !== text) {
    const b2 = el('button', { type: 'button', textContent: 'Use it' });
    const input = c.witness.input;
    b2.onclick = () => {
      state.text = input;
      $<HTMLTextAreaElement>('text').value = input;
      save();
      void showMatches(c);
    };
    verdict.append(' The whole pattern gives a different result on ', code(input), b2);
  } else if (!c.witness && canRead(state.to) && c.notes.some((n) => n.kind === 'differs') && c.pattern !== null) verdict.append(' A quick search found no text on which the whole pattern differs, but the note above still applies.');
};

const showBacktracking = async () => {
  const p = $('backtracking');
  p.className = 'backtracking';
  p.textContent = 'Checking for slow backtracking…';
  const r = await checker.run<BacktrackingReport>({ kind: 'check', pattern: state.pattern, flags: state.flags, from: state.from });
  if (!r) return;
  p.replaceChildren();
  if (!r.ok) p.append('Backtracking check: no answer in time.');
  else if (r.value.status === 'ok') p.append('Backtracking check: nothing suspicious found.');
  else if (r.value.status === 'unknown') p.append(`Backtracking check: no answer. ${r.value.reason}`);
  else {
    const v = r.value;
    p.classList.add('warn');
    p.append(v.growth === 'exponential' ? 'Warning: this pattern is likely to hang on some inputs. The work grows exponentially with the length, for example on ' : 'Warning: this pattern may be slow on long inputs, for example ', el('code', { textContent: v.attack }), v.growth === 'exponential' ? '' : `. The work grows with roughly the ${v.degree === 2 ? 'square' : v.degree === 3 ? 'cube' : `power ${v.degree}`} of the length.`);
  }
};

let current: Conversion | null = null;
let checkTimer = 0;
const update = async () => {
  save();
  clearTimeout(checkTimer);
  const error = $('error');
  mark([]);
  const slow = window.setTimeout(() => stamp('wait', 'Reading…'), 250);
  const r = await converter.run<Conversion>({ kind: 'convert', pattern: state.pattern, flags: state.flags, from: state.from, to: state.to, ...(state.replacement ? { replacement: state.replacement } : {}) });
  clearTimeout(slow);
  if (!r) return;
  error.hidden = r.ok;
  if (!r.ok) {
    current = null;
    error.textContent = `${r.error}${r.index ? ` (at position ${r.index})` : ''}`;
    stamp('cannot', 'Not readable');
    $('output').replaceChildren(el('p', { className: 'soft', textContent: 'Fix the source pattern to see the result.' }));
    $('notes').replaceChildren(el('li', { textContent: 'The notes appear here once the pattern can be read.' }));
    $('backtracking').textContent = '';
    void showMatches(null);
    return;
  }
  const c = (current = r.value);
  mark(c.notes);
  const v = overall(c.notes, c.pattern !== null);
  stamp(v.kind, v.text);
  const out = el('div', { className: 'out' });
  if (c.pattern === null) out.append(el('p', { className: 'error', textContent: `This pattern cannot be written in ${NAMES[state.to]}. The reasons are below.` }));
  else {
    out.append(block('Pattern', c.pattern, 'phrase'), block('Ready to paste', c.code!, 'main'));
    if (c.replacement !== null) out.append(block('Replacement string', c.replacement));
  }
  $('output').replaceChildren(out);
  showNotes(c);
  void showMatches(c);
  checkTimer = window.setTimeout(showBacktracking, 400);
};

// --- Wiring ---

for (const id of ['from', 'to'] as const) {
  const s = $<HTMLSelectElement>(id);
  s.append(...(id === 'to' ? TARGETS : FLAVOURS).map((f) => el('option', { value: f, textContent: NAMES[f] })));
  s.onchange = () => {
    if (id === 'from') state.from = s.value as Flavour;
    else state.to = s.value as Target;
    $<HTMLButtonElement>('swap').disabled = !canRead(state.to);
    if (id === 'from') {
      state.flags = [...state.flags].filter((f) => FLAGS[state.from].some(([x]) => x === f)).join('');
      fillForm();
    }
    void update();
  };
}
let typing = 0;
for (const id of ['pattern', 'replacement', 'text'] as const) {
  $<HTMLInputElement>(id).oninput = (e) => {
    state[id] = (e.target as HTMLInputElement).value;
    if (id === 'pattern') mark([]); // the old stamps no longer fit
    clearTimeout(typing);
    typing = window.setTimeout(() => {
      if (id === 'text') {
        save();
        void showMatches(current);
      } else void update();
    }, 150);
  };
}
// Pasting /pattern/flags over the whole field fills in the pattern and the flags. A path such as /usr/bin is left alone.
$<HTMLTextAreaElement>('pattern').onpaste = (e) => {
  const box = e.target as HTMLTextAreaElement;
  const m = state.from !== 'python' && box.selectionStart === 0 && box.selectionEnd === box.value.length ? /^\s*\/([^]+)\/([a-zA-Z]*)\s*$/.exec(e.clipboardData?.getData('text/plain') ?? '') : null;
  if (!m || [...m[2]!].some((f) => !(f in FLAG_HELP[state.from]))) return;
  e.preventDefault();
  clearTimeout(typing);
  Object.assign(state, { pattern: m[1]!, flags: [...new Set(state.from === 'js' ? m[2]!.replace(/[gd]/g, '') : m[2]!)].join('') }); // g and d do not change what matches
  fillForm();
  void update();
};
$('swap').onclick = () => {
  const to = state.to;
  if (!canRead(to)) return;
  const next: Partial<State> = { from: to, to: state.from };
  if (current?.pattern != null) Object.assign(next, { pattern: current.pattern, flags: current.flags, replacement: current.replacement ?? '' });
  else next.flags = [...state.flags].filter((f) => FLAGS[to].some(([x]) => x === f)).join('');
  Object.assign(state, next);
  fillForm();
  void update();
};
$('examples').append(
  ...EXAMPLES.map(({ name, state: s }) => {
    const b = el('button', { type: 'button', textContent: name });
    b.onclick = () => {
      Object.assign(state, { flags: '', replacement: '', text: '' }, s);
      fillForm();
      void update();
    };
    return b;
  }),
);
if (!load()) Object.assign(state, EXAMPLES[0]!.state);
fillForm();
void update();
window.addEventListener('hashchange', () => {
  if (load()) {
    fillForm();
    void update();
  }
});
