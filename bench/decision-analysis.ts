/**
 * Analysis of a decision-eval result. Reads the per-part and per-defect rows
 * and asks no model.
 *
 *   node --experimental-strip-types bench/decision-analysis.ts bench/results/decision-eval-dev.json
 *
 * Selection is made inside each pull request: a budget of 30% means that the
 * generative model may read 30% of the diff tokens of that pull request.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { HYPOTHESES } from "./hypotheses.ts";

interface Part { pr: string; file: string; tokens: number; general: number; specific: number; scores: Record<string, number>; defects: number[] }
interface Defect { pr: string; index: number; text: string; part: number | null; located: number; patterns: string[] }
const file = process.argv[2];
if (!file) throw new Error("usage: decision-analysis.ts <result.json> [--out file]");
const data = JSON.parse(readFileSync(file, "utf8")) as { partRows: Part[]; defectRows: Defect[]; split: string };
const parts = data.partRows;
const defects = data.defectRows;
const GENERAL = ["security", "logic", "concurrency", "regression"];
/** Optional second file from bench/decision-extra.ts: every hypothesis on every part, and the general questions asked the other way round. */
const extraFile = file.replace("decision-eval-", "decision-extra-");
const extra = existsSync(extraFile) && extraFile !== file ? (JSON.parse(readFileSync(extraFile, "utf8")) as { all16: Record<string, number>; opposite: Record<string, number> }[]) : undefined;
if (extra && extra.length !== parts.length) throw new Error("the extra pass does not line up with the parts");
const extraOf = new Map<Part, { all16: Record<string, number>; opposite: Record<string, number> }>(extra ? parts.map((p, i) => [p, extra[i]!]) : []);
const SPECIFIC = HYPOTHESES.map((h) => h.key);
/** Tokens of the questions sent with each part: they are decision-model input too. */
const QUESTION_TOKENS = 75;

// Deterministic pseudo-random numbers, so that every run gives the same baseline and intervals.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const prs = [...new Set(parts.map((p) => p.pr))];
const byPr = new Map(prs.map((pr) => [pr, { parts: parts.map((p, i) => ({ p, i })).filter((x) => x.p.pr === pr), defects: defects.filter((d) => d.pr === pr) }]));
const asked = (p: Part): string[] => SPECIFIC.filter((k) => k in p.scores);
const maxOf = (p: Part, keys: string[]): number => Math.max(0, ...keys.filter((k) => k in p.scores).map((k) => p.scores[k]!));

/** Ways to rank the parts of one pull request. Higher is reviewed first. */
const rankers: Record<string, (p: Part, r: () => number) => number> = {
  "decision: general + specific": (p) => Math.max(p.general, p.specific),
  "decision: 4 general": (p) => p.general,
  "decision: selected specific": (p) => p.specific,
  "decision: mean of top 3": (p) => { const v = Object.values(p.scores).sort((a, b) => b - a).slice(0, 3); return v.reduce((a, b) => a + b, 0) / Math.max(1, v.length); },
  "static: number of risk patterns": (p) => asked(p).length + p.tokens / 1e6,
  "diff size (largest first)": (p) => p.tokens,
  "diff size (smallest first)": (p) => -p.tokens,
  random: (_p, r) => r(),
};

/** Known defects found if the generative model reads only the top parts within `budget` of each PR's tokens. */
function recallAt(prList: string[], rank: (p: Part, r: () => number) => number, budget: number, r: () => number): { kept: number; located: number; all: number; tokens: number; total: number } {
  let kept = 0, located = 0, all = 0, tokens = 0, total = 0;
  for (const pr of prList) {
    const g = byPr.get(pr)!;
    const prTokens = g.parts.reduce((n, x) => n + x.p.tokens, 0);
    total += prTokens;
    const order = g.parts.map((x) => ({ ...x, s: rank(x.p, r) })).sort((a, b) => b.s - a.s);
    const chosen = new Set<number>();
    let used = 0;
    for (const x of order) {
      // A part is taken while the budget is not yet used up, so the smallest budget still reads one part.
      if (used >= budget * prTokens - 1e-9) break;
      chosen.add(x.i);
      used += x.p.tokens;
    }
    tokens += used;
    all += g.defects.length;
    for (const d of g.defects) if (d.part !== null) { located++; if (chosen.has(d.part)) kept++; }
  }
  return { kept, located, all, tokens, total };
}

function interval(values: number[]): [number, number] {
  const v = [...values].sort((a, b) => a - b);
  return [v[Math.floor(v.length * 0.025)]!, v[Math.min(v.length - 1, Math.floor(v.length * 0.975))]!];
}
/** PR-level bootstrap: resample pull requests with replacement. */
function bootstrap(stat: (prList: string[], r: () => number) => number, n = 2000): [number, number] {
  const r = rng(12345);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(stat(prs.map(() => prs[Math.floor(r() * prs.length)]!), r));
  return interval(out.filter((x) => Number.isFinite(x)));
}
const pct = (x: number): string => `${(x * 100).toFixed(0)}%`;
const ci = (c: [number, number]): string => `[${pct(c[0])}, ${pct(c[1])}]`;
const lines: string[] = [];
const say = (s = ""): void => void lines.push(s);

const located = defects.filter((d) => d.part !== null);
say(`# Decision-model analysis (${data.split} split)`);
say(`${prs.length} pull requests, ${parts.length} parts, ${parts.reduce((n, p) => n + p.tokens, 0)} diff tokens, ${defects.length} known defects, ${located.length} located in a part.`);

// 1. Hypothesis pipeline, stage by stage.
say("\n## 1. Hypothesis stages");
const typed = located.filter((d) => d.patterns.length > 0);
say(`Located defects with at least one hypothesis label: ${typed.length} of ${located.length}.`);
const covered = (d: Defect): boolean => d.patterns.some((k) => k in parts[d.part!]!.scores);
const stage = (prList: string[], t: number) => {
  const ds = prList.flatMap((pr) => byPr.get(pr)!.defects).filter((d) => d.part !== null && d.patterns.length > 0);
  const cov = ds.filter(covered);
  const hit = cov.filter((d) => d.patterns.some((k) => (parts[d.part!]!.scores[k] ?? 0) >= t));
  return { n: ds.length, coverage: ds.length ? cov.length / ds.length : NaN, conditional: cov.length ? hit.length / cov.length : NaN, endToEnd: ds.length ? hit.length / ds.length : NaN };
};
say(`Static coverage (the static test let the correct hypothesis be asked): ${pct(stage(prs, 0).coverage)} ${ci(bootstrap((l) => stage(l, 0).coverage))}`);
say("\n| Threshold | Classifier recall, given coverage | End-to-end hypothesis recall |\n|---|---|---|");
for (const t of [0.1, 0.2, 0.3, 0.5, 0.7]) say(`| ${t} | ${pct(stage(prs, t).conditional)} ${ci(bootstrap((l) => stage(l, t).conditional))} | ${pct(stage(prs, t).endToEnd)} ${ci(bootstrap((l) => stage(l, t).endToEnd))} |`);

// 2 and 3. Selection under the same token budget.
say("\n## 2. Recall of located defects when the generative model reads a fixed share of each pull request");
const budgets = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8];
say(`\n| Ranking | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
const point = (name: string, b: number): number => {
  if (name !== "random") { const x = recallAt(prs, rankers[name]!, b, rng(1)); return x.kept / Math.max(1, x.located); }
  const r = rng(7); let s = 0; for (let i = 0; i < 300; i++) { const x = recallAt(prs, rankers.random!, b, r); s += x.kept / Math.max(1, x.located); } return s / 300;
};
for (const name of Object.keys(rankers)) say(`| ${name} | ${budgets.map((b) => `${pct(point(name, b))} ${ci(bootstrap((l, r) => { const x = recallAt(l, rankers[name]!, b, r); return x.kept / Math.max(1, x.located); }, 1000))}`).join(" | ")} |`);
say("\nDifference in recall, decision (general + specific) minus each baseline, with a 95% interval from the PR-level bootstrap. An interval that includes 0 shows no measured advantage.");
say(`\n| Baseline | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
for (const base of ["random", "diff size (largest first)", "static: number of risk patterns", "decision: 4 general", "decision: selected specific"]) {
  say(`| ${base} | ${budgets.map((b) => { const c = bootstrap((l, r) => { const a = recallAt(l, rankers["decision: general + specific"]!, b, r); const z = recallAt(l, rankers[base]!, b, r); return (a.kept - z.kept) / Math.max(1, a.located); }, 1000); return `${(c[0] * 100).toFixed(0)} to ${(c[1] * 100).toFixed(0)} pts`; }).join(" | ")} |`);
}

// 4. Recall against net savings, with the decision model's own tokens counted.
say("\n## 3. Recall against inference saved, by threshold (general + specific)");
say("Net saving counts the decision model's input (each part once, plus its questions) as a cost against the generative tokens that are not sent.");
say("\n| Threshold | Parts sent on | Generative tokens saved | Decision tokens spent | Net saving | Recall of located | Recall of all |\n|---|---|---|---|---|---|---|");
const total = parts.reduce((n, p) => n + p.tokens, 0);
const decisionCost = parts.reduce((n, p) => n + p.tokens + QUESTION_TOKENS * Object.keys(p.scores).length, 0);
const atThreshold = (prList: string[], t: number, score: (p: Part) => number) => {
  const ps = prList.flatMap((pr) => byPr.get(pr)!.parts);
  const ds = prList.flatMap((pr) => byPr.get(pr)!.defects);
  const tot = ps.reduce((n, x) => n + x.p.tokens, 0);
  const sent = ps.filter((x) => score(x.p) >= t);
  const loc = ds.filter((d) => d.part !== null);
  const kept = loc.filter((d) => score(parts[d.part!]!) >= t);
  return { sentParts: sent.length, saved: 1 - sent.reduce((n, x) => n + x.p.tokens, 0) / tot, recallLocated: kept.length / Math.max(1, loc.length), recallAll: kept.length / Math.max(1, ds.length) };
};
const either = (p: Part): number => Math.max(p.general, p.specific);
for (const t of [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.7]) {
  const a = atThreshold(prs, t, either);
  say(`| ${t} | ${a.sentParts}/${parts.length} | ${pct(a.saved)} | ${pct(decisionCost / total)} of the diff | ${pct(a.saved - decisionCost / total)} | ${pct(a.recallLocated)} ${ci(bootstrap((l) => atThreshold(l, t, either).recallLocated))} | ${pct(a.recallAll)} |`);
}

// 5. Calibration.
say("\n## 4. Calibration: parts by highest score, and the share that hold a located defect");
say("\n| Score band | Parts | With a defect | Share |\n|---|---|---|---|");
for (const [lo, hi] of [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.5], [0.5, 0.7], [0.7, 0.9], [0.9, 1.01]] as const) {
  const band = parts.filter((p) => either(p) >= lo && either(p) < hi);
  say(`| ${lo} to ${Math.min(1, hi)} | ${band.length} | ${band.filter((p) => p.defects.length).length} | ${band.length ? pct(band.filter((p) => p.defects.length).length / band.length) : "-"} |`);
}

// 6. Disagreement between related questions as a sign of uncertainty.
say("\n## 5. Disagreement between a general question and its specific questions");
const families: Record<string, string[]> = { security: ["authz", "injection"], concurrency: ["race", "unawaited"], logic: ["condition", "boundary", "nullish", "wrong_name", "error_handling", "types", "time_units"], regression: ["removed_guard", "contract"] };
const gap = (p: Part): number => Math.max(0, ...Object.entries(families).map(([g, ks]) => { const s = maxOf(p, ks); return ks.some((k) => k in p.scores) ? Math.abs((p.scores[g] ?? 0) - s) : 0; }));
say("\n| Largest gap between a general score and its specific scores | Parts | With a defect | Share |\n|---|---|---|---|");
for (const [lo, hi] of [[0, 0.1], [0.1, 0.25], [0.25, 0.5], [0.5, 1.01]] as const) {
  const band = parts.filter((p) => gap(p) >= lo && gap(p) < hi);
  say(`| ${lo} to ${Math.min(1, hi)} | ${band.length} | ${band.filter((p) => p.defects.length).length} | ${band.length ? pct(band.filter((p) => p.defects.length).length / band.length) : "-"} |`);
}
const low = parts.filter((p) => either(p) < 0.2);
say(`\nOf the ${low.length} parts with a highest score below 0.2, ${low.filter((p) => p.defects.length).length} hold a defect. Among those, the gap is 0.1 or more for ${low.filter((p) => p.defects.length && gap(p) >= 0.1).length}.`);

if (extra) {
  rankers["decision: all 16 specific"] = (p) => Math.max(...Object.values(extraOf.get(p)!.all16));
  rankers["decision: general + all 16"] = (p) => Math.max(p.general, ...Object.values(extraOf.get(p)!.all16));
  say("\n## 6. All 16 hypotheses on every part, against the statically selected ones");
  say(`\n| Ranking | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
  for (const name of ["decision: 4 general", "decision: selected specific", "decision: all 16 specific", "decision: general + all 16"]) say(`| ${name} | ${budgets.map((b) => `${pct(point(name, b))} ${ci(bootstrap((l, r) => { const x = recallAt(l, rankers[name]!, b, r); return x.kept / Math.max(1, x.located); }, 1000))}`).join(" | ")} |`);
  say(`\n| All 16 minus | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
  for (const base of ["decision: 4 general", "decision: selected specific"]) say(`| ${base} | ${budgets.map((b) => { const c = bootstrap((l, r) => { const a = recallAt(l, rankers["decision: all 16 specific"]!, b, r); const z = recallAt(l, rankers[base]!, b, r); return (a.kept - z.kept) / Math.max(1, a.located); }, 1000); return `${(c[0] * 100).toFixed(0)} to ${(c[1] * 100).toFixed(0)} pts`; }).join(" | ")} |`);
  const asks = parts.reduce((n, p) => n + asked(p).length, 0);
  say(`\nStatic selection asked ${asks} specific questions (${(asks / parts.length).toFixed(1)} per part); all 16 asks ${parts.length * 16}.`);
  // The same hypothesis on the same part, asked alone with 15 others or with the selected set: how stable is the score?
  const pairs = parts.flatMap((p) => asked(p).map((k) => [p.scores[k]!, extraOf.get(p)!.all16[k]!] as const));
  say(`The same hypothesis on the same part in the two passes: mean absolute difference ${(pairs.reduce((n, [a, b]) => n + Math.abs(a - b), 0) / pairs.length).toFixed(3)}; ${pct(pairs.filter(([a, b]) => Math.abs(a - b) >= 0.2).length / pairs.length)} differ by 0.2 or more.`);

  say("\n## 7. The general questions asked the other way round");
  say("A consistent classifier gives p to a question and 1 - p to its opposite. The inconsistency of a part is the largest |p + q - 1| over the four questions.");
  const incons = (p: Part): number => Math.max(...GENERAL.map((k) => Math.abs(p.scores[k]! + extraOf.get(p)!.opposite[k]! - 1)));
  const both = (p: Part): number => Math.max(...GENERAL.map((k) => (p.scores[k]! + 1 - extraOf.get(p)!.opposite[k]!) / 2));
  say("\n| Inconsistency | Parts | With a defect | Share |\n|---|---|---|---|");
  for (const [lo, hi] of [[0, 0.1], [0.1, 0.2], [0.2, 0.35], [0.35, 0.5], [0.5, 1.01]] as const) {
    const band = parts.filter((p) => incons(p) >= lo && incons(p) < hi);
    say(`| ${lo} to ${Math.min(1, hi)} | ${band.length} | ${band.filter((p) => p.defects.length).length} | ${band.length ? pct(band.filter((p) => p.defects.length).length / band.length) : "-"} |`);
  }
  const lowParts = parts.filter((p) => either(p) < 0.2);
  const missedLow = lowParts.filter((p) => p.defects.length);
  const med = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? NaN;
  say(`\nParts with a highest score below 0.2: ${lowParts.length}, of which ${missedLow.length} hold a defect. Median inconsistency: ${med(missedLow.map(incons)).toFixed(2)} for those with a defect, ${med(lowParts.filter((p) => !p.defects.length).map(incons)).toFixed(2)} for those with none.`);
  rankers["decision: mean of question and opposite (general)"] = both;
  rankers["decision: general + specific, plus inconsistency"] = (p) => either(p) + 0.5 * incons(p);
  say(`\n| Ranking | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
  for (const name of ["decision: 4 general", "decision: mean of question and opposite (general)", "decision: general + specific", "decision: general + specific, plus inconsistency"]) say(`| ${name} | ${budgets.map((b) => pct(point(name, b))).join(" | ")} |`);
}

// Requests, not tokens: what the free quota of a strong model counts.
say("\n## 8. Generative requests, if each part that is sent on costs one request");
say("\n| Threshold | Generative requests | Saved | Decision requests | Recall of located |\n|---|---|---|---|---|");
for (const t of [0.1, 0.15, 0.2, 0.3, 0.5]) { const a = atThreshold(prs, t, either); say(`| ${t} | ${a.sentParts} | ${pct(1 - a.sentParts / parts.length)} | ${parts.length} | ${pct(a.recallLocated)} |`); }

// The frozen configuration ranks by the four general questions only: give its paired differences too.
say("\n## 9. Difference in recall, decision (4 general questions) minus each baseline");
say(`\n| Baseline | ${budgets.map((b) => pct(b)).join(" | ")} |\n|---|${budgets.map(() => "---").join("|")}|`);
for (const base of ["random", "diff size (largest first)", "diff size (smallest first)", "static: number of risk patterns"]) {
  say(`| ${base} | ${budgets.map((b) => { const c = bootstrap((l, r) => { const a = recallAt(l, rankers["decision: 4 general"]!, b, r); const z = recallAt(l, rankers[base]!, b, r); return (a.kept - z.kept) / Math.max(1, a.located); }, 1000); return `${(c[0] * 100).toFixed(0)} to ${(c[1] * 100).toFixed(0)} pts`; }).join(" | ")} |`);
}
const general4 = (p: Part): number => p.general;
say("\n| Threshold (4 general) | Parts sent on | Generative tokens not sent | Recall of located |\n|---|---|---|---|");
for (const t of [0.15, 0.2]) { const a = atThreshold(prs, t, general4); say(`| ${t} | ${a.sentParts}/${parts.length} | ${pct(a.saved)} | ${pct(a.recallLocated)} ${ci(bootstrap((l) => atThreshold(l, t, general4).recallLocated))} |`); }

const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1]! : undefined;
if (out) writeFileSync(out, `${lines.join("\n")}\n`);
console.log(lines.join("\n"));
