/** Reads a pattern of any flavour into the common tree. */
import type { Flavour, Parsed } from './ast.ts';
import { JavaParser } from './java.ts';
import { Parser } from './parser.ts';

export { FLAG_HELP } from './parser.ts';

export const parse = (pattern: string, flags: string, flavour: Flavour): Parsed => new (flavour === 'java' ? JavaParser : Parser)(pattern, flags, flavour).parse();
