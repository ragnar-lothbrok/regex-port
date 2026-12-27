/** Unicode property names: which flavour accepts what, and how it is spelled. */
import type { Prop } from './ast.ts';
import { propRegex } from './charset.ts';

/** Short general category names. PCRE2 accepts only these; JavaScript accepts the long names too. */
const GC_LONG: Record<string, string> = {
  Other: 'C', Control: 'Cc', cntrl: 'Cc', Format: 'Cf', Unassigned: 'Cn', Private_Use: 'Co', Surrogate: 'Cs',
  Letter: 'L', Cased_Letter: 'LC', Lowercase_Letter: 'Ll', Modifier_Letter: 'Lm', Other_Letter: 'Lo',
  Titlecase_Letter: 'Lt', Uppercase_Letter: 'Lu', Mark: 'M', Combining_Mark: 'M', Spacing_Mark: 'Mc',
  Enclosing_Mark: 'Me', Nonspacing_Mark: 'Mn', Number: 'N', Decimal_Number: 'Nd', digit: 'Nd', Letter_Number: 'Nl',
  Other_Number: 'No', Punctuation: 'P', punct: 'P', Connector_Punctuation: 'Pc', Dash_Punctuation: 'Pd',
  Close_Punctuation: 'Pe', Final_Punctuation: 'Pf', Initial_Punctuation: 'Pi', Other_Punctuation: 'Po',
  Open_Punctuation: 'Ps', Symbol: 'S', Currency_Symbol: 'Sc', Modifier_Symbol: 'Sk', Math_Symbol: 'Sm',
  Other_Symbol: 'So', Separator: 'Z', Line_Separator: 'Zl', Paragraph_Separator: 'Zp', Space_Separator: 'Zs',
};
const GC = new Set(Object.values(GC_LONG));

/** Binary properties that both JavaScript and PCRE2 (10.40+) know by the same name. */
const BINARY = [
  'ASCII', 'Alphabetic', 'Any', 'Case_Ignorable', 'Cased', 'Dash', 'Default_Ignorable_Code_Point', 'Deprecated', 'Diacritic',
  'Emoji', 'Emoji_Component', 'Emoji_Modifier', 'Emoji_Modifier_Base', 'Emoji_Presentation', 'Extended_Pictographic',
  'Extender', 'Grapheme_Base', 'Grapheme_Extend', 'Hex_Digit', 'ASCII_Hex_Digit', 'ID_Continue', 'ID_Start', 'Ideographic',
  'Join_Control', 'Lowercase', 'Math', 'Noncharacter_Code_Point', 'Pattern_Syntax', 'Pattern_White_Space', 'Quotation_Mark',
  'Radical', 'Regional_Indicator', 'Sentence_Terminal', 'Soft_Dotted', 'Terminal_Punctuation', 'Unified_Ideograph',
  'Uppercase', 'Variation_Selector', 'White_Space', 'XID_Continue', 'XID_Start',
];
const loose = (s: string) => s.toLowerCase().replace(/[\s_-]/g, '');
const BIN_LOOSE = new Map(BINARY.map((b) => [loose(b), b]));
const GC_LOOSE = new Map([...GC].map((g) => [loose(g), g]));

/** Scripts are looked up through the JavaScript engine, which wants the exact spelling. */
const scriptName = (raw: string): string | null => {
  const title = raw.trim().replace(/[\s-]/g, '_').toLowerCase().replace(/(^|_)([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
  for (const c of [raw.trim(), title]) if (/^\w+$/.test(c) && propRegex({ kind: 'sc', value: c })) return c;
  return null;
};

export const parseJsProp = (raw: string): Prop | null => {
  const [name, value] = raw.split('=') as [string, string | undefined];
  if (value !== undefined) {
    if (name === 'General_Category' || name === 'gc') return parseJsProp(value);
    if (name === 'Script' || name === 'sc') return { kind: 'sc', value };
    if (name === 'Script_Extensions' || name === 'scx') return { kind: 'scx', value };
    return null;
  }
  if (GC_LONG[name]) return { kind: 'gc', value: GC_LONG[name]! };
  if (GC.has(name)) return { kind: 'gc', value: name };
  return propRegex({ kind: 'bin', value: name }) ? { kind: 'bin', value: name } : null;
};

export const parsePcreProp = (raw: string): Prop | null => {
  const m = /^\s*(sc|script|scx|script\s*_?extensions)\s*[:=]\s*(.+)$/i.exec(raw);
  if (m) {
    const s = scriptName(m[2]!);
    return s ? { kind: /^scr?i?p?t?$/i.test(m[1]!) && loose(m[1]!) !== 'scx' ? 'sc' : 'scx', value: s } : null;
  }
  const key = loose(raw);
  if (key === 'l&' || key === 'lc') return { kind: 'gc', value: 'LC' };
  const g = GC_LOOSE.get(key);
  if (g) return { kind: 'gc', value: g };
  const b = BIN_LOOSE.get(key);
  if (b) return { kind: 'bin', value: b };
  const s = scriptName(raw);
  return s ? { kind: 'scx', value: s } : null; // PCRE2 treats a bare script name as script extensions
};

/** The text inside \p{...} for PCRE2, or null when PCRE2 has no such property. */
export const pcreProp = (p: Prop): string | null => {
  if (p.kind === 'gc') return p.value === 'LC' ? 'L&' : p.value;
  if (p.kind === 'bin') return BIN_LOOSE.has(loose(p.value)) ? p.value : null;
  return `${p.kind}:${p.value}`;
};

/** Binary properties java.util.regex knows as \\p{IsName}. The emoji ones need Java 21. */
const JAVA_BINARY = ['Alphabetic', 'Ideographic', 'Lowercase', 'Uppercase', 'White_Space', 'Hex_Digit', 'Join_Control', 'Noncharacter_Code_Point', 'Emoji', 'Emoji_Presentation', 'Emoji_Modifier', 'Emoji_Modifier_Base', 'Emoji_Component', 'Extended_Pictographic'];

/** The text inside \\p{...} for Java, or null when Java has no such property. */
export const javaProp = (p: Prop): string | null => {
  if (p.kind === 'gc') return p.value;
  if (p.kind === 'sc') return `Is${p.value}`;
  if (p.kind === 'bin') return JAVA_BINARY.includes(p.value) ? `Is${p.value}` : null;
  return null; // no script extensions
};
