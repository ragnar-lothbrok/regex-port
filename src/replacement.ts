/** Translates replacement strings: "$1" in JavaScript, "\1" in Python, "${1}" in PCRE2, "$1" with \\ in Java. */
import { type Flavour, type Parsed, RegexSyntaxError, type Target, eitherOr } from './ast.ts';
import { type Draft, flavourName } from './generate.ts';

export type Piece = { t: 'text'; s: string } | { t: 'group'; n: number } | { t: 'before' } | { t: 'after' } | { t: 'input' };

export const parseReplacement = (src: string, flavour: Flavour, parsed: Parsed): Piece[] => {
  const out: Piece[] = [];
  const text = (s: string) => {
    const last = out[out.length - 1];
    if (last?.t === 'text') last.s += s;
    else out.push({ t: 'text', s });
  };
  const total = parsed.groupCount;
  const group = (n: number, at: number) => {
    const all = [...parsed.shared.values()].find((v) => v[0] === n && parsed.oneGroup?.has(v[1]!));
    if (all) return void shared([...parsed.shared].find(([, v]) => v === all)![0], at);
    if (n > total) throw new RegexSyntaxError(`The replacement refers to group ${n}, which does not exist`, at);
    out.push({ t: 'group', n });
  };
  /** A name that several groups share stands for the one that matched, and the others add nothing. */
  const shared = (name: string, at: number): boolean => {
    const all = parsed.shared.get(name);
    if (!all) return false;
    if (!all.every((a, k) => all.slice(k + 1).every((b) => eitherOr(parsed.node, a, b)))) throw new RegexSyntaxError(`The replacement uses "${name}", and more than one group with that name can match. Use a group number`, at);
    for (const n of all) out.push({ t: 'group', n });
    return true;
  };
  const named = (name: string, at: number) => {
    if (shared(name, at)) return;
    const n = parsed.names.get(name);
    if (n === undefined) throw new RegexSyntaxError(`The replacement refers to an unknown group "${name}"`, at);
    out.push({ t: 'group', n });
  };
  let i = 0;
  const take = (re: RegExp): RegExpExecArray | null => {
    const m = re.exec(src.slice(i));
    if (m) i += m[0].length;
    return m;
  };
  while (i < src.length) {
    const at = i;
    let m: RegExpExecArray | null;
    if (flavour === 'js') {
      if ((m = take(/^[^$]+/))) text(m[0]);
      else if (take(/^\$\$/)) text('$');
      else if (take(/^\$&/)) out.push({ t: 'group', n: 0 });
      else if (take(/^\$`/)) out.push({ t: 'before' });
      else if (take(/^\$'/)) out.push({ t: 'after' });
      else if ((m = /^\$(\d\d?)/.exec(src.slice(i)))) {
        const two = Number(m[1]);
        const one = Number(m[1]![0]);
        if (m[1]!.length === 2 && two >= 1 && two <= total) {
          out.push({ t: 'group', n: two });
          i += 3;
        } else if (one >= 1 && one <= total) {
          out.push({ t: 'group', n: one });
          i += 2;
        } else {
          text('$');
          i++;
        }
      } else if (parsed.names.size && (m = take(/^\$<([^>]*)>/))) {
        const n = parsed.names.get(m[1]!);
        if (!shared(m[1]!, at) && n !== undefined) out.push({ t: 'group', n }); // unknown names give an empty string
      } else {
        text('$');
        i++;
      }
    } else if (flavour === 'python' || flavour === 'pyregex') {
      if ((m = take(/^[^\\]+/))) text(m[0]);
      else if ((m = take(/^\\g<([^>]*)>/))) {
        if (/^\d+$/.test(m[1]!)) group(Number(m[1]), at);
        else named(m[1]!, at);
      } else if ((m = take(/^\\(0[0-7]{0,2}|[0-3][0-7]{2})/))) text(String.fromCharCode(parseInt(m[1]!, 8)));
      else if ((m = take(/^\\([1-9]\d?)/))) group(Number(m[1]), at);
      else if ((m = take(/^\\([\s\S])/))) {
        const simple: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };
        const c = m[1]!;
        if (simple[c] !== undefined) text(simple[c]!);
        else if (/[a-zA-Z]/.test(c)) throw new RegexSyntaxError(`Unknown escape \\${c} in the replacement`, at);
        else text(`\\${c}`);
      } else throw new RegexSyntaxError('The replacement ends with a backslash', at);
    } else if (flavour === 'java') {
      if ((m = take(/^[^$\\]+/))) text(m[0]);
      else if ((m = take(/^\\([\s\S])/u))) text(m[1]!);
      else if ((m = take(/^\$\{([A-Za-z][A-Za-z0-9]*)\}/))) named(m[1]!, at);
      else if ((m = take(/^\$(\d)/))) {
        let n = Number(m[1]); // further digits count only while there is such a group
        while (/\d/.test(src[i] ?? '') && n * 10 + Number(src[i]) <= total) n = n * 10 + Number(src[i++]);
        group(n, at);
      } else throw new RegexSyntaxError(src[at] === '$' ? 'In a Java replacement "$" must be followed by a group number or a name in {}; write \\$ for the character' : 'The replacement ends with a backslash', at);
    } else {
      if ((m = take(/^[^$]+/))) text(m[0]);
      else if (take(/^\$\$/)) text('$');
      else if (take(/^\$&/)) out.push({ t: 'group', n: 0 });
      else if (take(/^\$`/)) out.push({ t: 'before' });
      else if (take(/^\$'/)) out.push({ t: 'after' });
      else if (take(/^\$_/)) out.push({ t: 'input' });
      else if ((m = take(/^\$(?:(\d+)|\{(\d+)\})/))) group(Number(m[1] ?? m[2]), at);
      else if ((m = take(/^\$(?:([\p{L}_][\p{L}\p{N}_]*)|\{([\p{L}_][\p{L}\p{N}_]*)\}|<([^>]*)>)/u))) named((m[1] ?? m[2] ?? m[3])!, at);
      else throw new RegexSyntaxError('Unsupported $ sequence in the replacement', at);
    }
  }
  return out;
};

export const writeReplacement = (pieces: Piece[], target: Target, groups: number[], note: (d: Draft) => void): string => {
  let out = '';
  for (const p of pieces) {
    if (p.t === 'text' && target === 'java') out += (/\$\d+$/.test(out) && /^\d/.test(p.s) ? '\\' : '') + p.s.replace(/[\\$]/g, '\\$&'); // "\0" keeps a digit apart from "$1"
    else if (p.t === 'text') out += target === 'python' || target === 'pyregex' ? p.s.replace(/\\/g, '\\\\') : p.s.replace(/\$/g, '$$$$');
    else if (p.t === 'group') {
      const n = groups[p.n] ?? p.n;
      if (target === 'python' || target === 'pyregex') out += `\\g<${n}>`;
      else if (target === 'pcre2') out += `\${${n}}`;
      else if (target === 'java') out += `$${n}`;
      else out += n === 0 ? '$&' : `$${String(n).padStart(2, '0')}`;
    } else if (target === 'python' || target === 'pyregex' || target === 'java' || (p.t === 'input' && target === 'js')) {
      const what = p.t === 'before' ? 'the text before the match' : p.t === 'after' ? 'the text after the match' : 'the whole input';
      note({ kind: 'cannot', code: 'replacement', message: `${flavourName(target)} replacement strings cannot insert ${what}. Pass a function instead of a string.` });
    } else {
      if (target === 'pcre2') note({ kind: 'safe', code: 'needs-version', message: "$` and $' in a replacement string need PCRE2 10.45 or newer. Older versions report an error." });
      out += p.t === 'before' ? '$`' : p.t === 'after' ? "$'" : '$_';
    }
  }
  if (target === 'js') out = out.replace(/\$0([1-9])(?!\d)/g, '$$$1'); // $01 -> $1 where no digit follows
  return out;
};
