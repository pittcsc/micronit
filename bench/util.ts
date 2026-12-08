/** Pure helpers for the benchmark scripts. Importing this file runs nothing. */

/** `--set` values are JSON when they parse (numbers, booleans, arrays), otherwise the raw string. */
export function parseSetValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Sets `obj[a][b]...` for the dotted path "a.b". Returns false when the last key did not exist before. */
export function setPath(obj: Record<string, unknown>, path: string, value: unknown): boolean {
  const keys = path.split(".");
  if (keys.some((k) => !k || k === "__proto__" || k === "constructor" || k === "prototype")) throw new Error(`--set: invalid path "${path}"`);
  let at = obj;
  let existed = true;
  for (const k of keys.slice(0, -1)) {
    if (at[k] === undefined) {
      existed = false;
      at[k] = {};
    }
    const next = at[k];
    if (next === null || typeof next !== "object" || Array.isArray(next)) throw new Error(`--set ${path}: "${k}" is not an object`);
    at = next as Record<string, unknown>;
  }
  const last = keys.at(-1)!;
  existed &&= Object.hasOwn(at, last);
  at[last] = value;
  return existed;
}

/**
 * Applies `key=value` overrides in order and returns what was applied.
 * An unknown key gives a warning, not an error: fields that other branches add must be settable before they merge.
 */
export function applyOverrides(obj: object, sets: readonly string[], warn: (message: string) => void = () => {}): Record<string, unknown> {
  const applied: Record<string, unknown> = {};
  for (const s of sets) {
    const eq = s.indexOf("=");
    if (eq < 1) throw new Error(`--set expects key=value, got "${s}"`);
    const key = s.slice(0, eq);
    const value = parseSetValue(s.slice(eq + 1));
    if (!setPath(obj as Record<string, unknown>, key, value)) warn(`--set ${key}: no such field in the config; set anyway`);
    applied[key] = value;
  }
  return applied;
}

/** The fields of a benchmark case that the quality metrics need. */
export interface ScoredCase {
  golden: number;
  caught: number;
  findings: { matched: boolean }[];
}

export interface Pooled {
  golden: number;
  caught: number;
  findings: number;
  truePositives: number;
  precision: number;
  recall: number;
  f1: number;
}

/** Pooled over the cases, with the same conventions as `summarize` in run.ts. */
export function pooled(cases: readonly ScoredCase[]): Pooled {
  let golden = 0;
  let caught = 0;
  let findings = 0;
  let truePositives = 0;
  for (const c of cases) {
    golden += c.golden;
    caught += c.caught;
    findings += c.findings.length;
    for (const f of c.findings) if (f.matched) truePositives++;
  }
  const precision = findings ? truePositives / findings : 1;
  const recall = golden ? caught / golden : 1;
  return { golden, caught, findings, truePositives, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0 };
}

/** Small seeded generator (mulberry32), so that the intervals are the same on each run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Interval {
  diff: number;
  low: number;
  high: number;
}

/**
 * Difference `other - base` of the pooled metrics, with a percentile interval from a paired bootstrap.
 * `base[i]` and `other[i]` must be the same pull request: one resample of pull requests is used for both runs,
 * so the difficulty of the pull requests cancels out of the difference.
 */
export function pairedBootstrap(base: readonly ScoredCase[], other: readonly ScoredCase[], opts: { samples?: number; seed?: number; level?: number } = {}): Record<"recall" | "precision" | "f1", Interval> {
  if (base.length !== other.length) throw new Error("paired bootstrap needs the same cases in both runs");
  const { samples = 2000, seed = 1, level = 0.95 } = opts;
  const keys = ["recall", "precision", "f1"] as const;
  const n = base.length;
  const next = rng(seed);
  const diffs: Record<(typeof keys)[number], number[]> = { recall: [], precision: [], f1: [] };
  for (let s = 0; s < samples && n > 0; s++) {
    const a: ScoredCase[] = [];
    const b: ScoredCase[] = [];
    for (let i = 0; i < n; i++) {
      const j = Math.floor(next() * n);
      a.push(base[j]!);
      b.push(other[j]!);
    }
    const pa = pooled(a);
    const pb = pooled(b);
    for (const k of keys) diffs[k].push(pb[k] - pa[k]);
  }
  const pa = pooled(base);
  const pb = pooled(other);
  const out = {} as Record<(typeof keys)[number], Interval>;
  for (const k of keys) {
    const sorted = diffs[k].sort((x, y) => x - y);
    const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))] ?? pb[k] - pa[k];
    out[k] = { diff: pb[k] - pa[k], low: at((1 - level) / 2), high: at((1 + level) / 2) };
  }
  return out;
}
