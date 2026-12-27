/** Runs patterns on the real engines and returns matches in one common form. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Match, Target } from '../src/index.ts';

const script = fileURLToPath(new URL('./engines/engines.py', import.meta.url));
const python = process.env.PYTHON ?? 'python3';

export type Job = { flavour: Target; pattern: string; flags: string; input: string; replacement?: string; noAutoPossess?: boolean };
export type Result = { matches?: Match[]; output?: string; error?: string };

/** Code point offset to string index, keeping fractions for positions inside a character. */
const toIndex = (input: string): ((cp: number) => number) => {
  const at: number[] = [0];
  for (const c of input) at.push(at[at.length - 1]! + c.length);
  return (cp) => {
    const lo = Math.floor(cp);
    return lo === cp ? at[lo]! : at[lo]! + (cp - lo) * (at[lo + 1]! - at[lo]!);
  };
};

export const round = (x: number): number => Math.round(x * 1000) / 1000;

/**
 * PCRE2's auto-possessify step is meant to be an invisible speed-up, but it
 * changes results for \R and for some atomic groups (see the README). Source
 * patterns that use those are run without it, which gives the documented result.
 */
export const needsPlainPcre = (flavour: Target, pattern: string): boolean => flavour === 'pcre2' && /\\[RNhv]|\(\?>|[+*?}]\+/i.test(pattern);

const runJs = (j: Job): Result => {
  try {
    if (j.replacement !== undefined) {
      const re = new RegExp(j.pattern, j.flags.replace(/g/, '') + 'g');
      return { output: j.input.replace(re, j.replacement) };
    }
    const re = new RegExp(j.pattern, j.flags.replace(/[gd]/g, '') + 'gd');
    const matches = [...j.input.matchAll(re)].map((m) => [...(m.indices as unknown as ([number, number] | undefined)[])].map((x) => x ?? null));
    // V8 also reports empty matches between the two halves of a surrogate pair
    // when the u flag is set. The ECMAScript spec steps over those positions.
    const inside = (i: number) => /[\ud800-\udbff]/.test(j.input[i - 1] ?? '') && /[\udc00-\udfff]/.test(j.input[i] ?? '');
    return { matches: re.unicode || re.unicodeSets ? matches.filter((m) => !(m[0]![0] === m[0]![1] && inside(m[0]![0]))) : matches };
  } catch (e) {
    return { error: (e as Error).message };
  }
};

// --- Java ---

const javaSource = fileURLToPath(new URL('./engines/JavaEngine.java', import.meta.url));
const javaBin = (tool: string) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', tool) : tool);
let javaClasses: string | null | undefined;

/** Compiles the Java runner once. Returns null when there is no JDK, and the Java checks are then skipped. */
const javaDir = (): string | null => {
  if (javaClasses !== undefined) return javaClasses;
  const dir = mkdtempSync(join(tmpdir(), 'regex-port-java-'));
  const r = spawnSync(javaBin('javac'), ['-encoding', 'UTF-8', '-d', dir, javaSource], { encoding: 'utf8' });
  if (r.status !== 0) {
    rmSync(dir, { recursive: true });
    if (r.error === undefined && !/Unable to locate a Java Runtime|No Java runtime/i.test(r.stderr)) throw new Error(`javac failed: ${r.stderr}`);
    return (javaClasses = null);
  }
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return (javaClasses = dir);
};
export const hasJava = (): boolean => javaDir() !== null;

const runJava = (jobs: Job[]): Result[] => {
  const dir = javaDir();
  if (dir === null) throw new Error('No JDK found. Set JAVA_HOME, or leave Java out of this run.');
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const file = join(dir, `jobs-${process.pid}-${Math.random().toString(36).slice(2)}.tsv`);
  writeFileSync(file, jobs.map((j) => [j.flags, b64(j.pattern), b64(j.input), ...(j.replacement === undefined ? [] : [b64(j.replacement)])].join('\t')).join('\n'));
  const r = spawnSync(javaBin('java'), ['-Xss4m', '-cp', dir, 'JavaEngine', file], { encoding: 'utf8', maxBuffer: 1 << 30 });
  rmSync(file);
  if (r.status !== 0) throw new Error(`JavaEngine failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as Result[];
};

export const run = (jobs: Job[]): Result[] => {
  const out: Result[] = new Array(jobs.length);
  const remote: { at: number; job: Job }[] = [];
  const java: { at: number; job: Job }[] = [];
  jobs.forEach((job, at) => {
    if (job.flavour === 'js') out[at] = runJs(job);
    else if (job.flavour === 'java') java.push({ at, job });
    else remote.push({ at, job });
  });
  const place = (list: { at: number; job: Job }[], results: Result[]) =>
    results.forEach((res, i) => {
      const { at, job } = list[i]!;
      if (res.matches) {
        const at = toIndex(job.input);
        const f = (cp: number) => round(at(cp));
        res = { matches: res.matches.map((m) => m.map((s) => s && [f(s[0]), f(s[1])])) };
      }
      out[at] = res;
    });
  if (java.length) place(java, runJava(java.map((j) => j.job)));
  if (remote.length) {
    const payload = JSON.stringify(remote.map(({ job: { flavour, ...rest } }) => ({ engine: flavour, ...rest })));
    const dir = mkdtempSync(join(tmpdir(), 'regex-port-'));
    const file = join(dir, 'jobs.json');
    writeFileSync(file, payload);
    const r = spawnSync(python, [script, file], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 30 });
    rmSync(dir, { recursive: true });
    if (r.status !== 0) throw new Error(`engines.py failed: ${r.stderr}`);
    place(remote, JSON.parse(r.stdout) as Result[]);
  }
  return out;
};

export const versions = (): Record<string, string> => ({
  node: process.version,
  nodeUnicode: process.versions.unicode!,
  ...(JSON.parse(spawnSync(python, [script, '--version'], { encoding: 'utf8' }).stdout) as Record<string, string>),
  ...(hasJava() ? (JSON.parse(spawnSync(javaBin('java'), ['-cp', javaDir()!, 'JavaEngine', '--version'], { encoding: 'utf8' }).stdout) as Record<string, string>) : {}),
});
