/**
 * Paired comparison of finished benchmark runs. No model calls.
 *
 *   node --experimental-strip-types bench/compare.ts <baseline-label> <label> [<label> ...]
 *
 * Options: --dir <path>      results directory (default: bench/results next to this script)
 *          --complete-only   also drop a pull request that was partial or failed in any run
 *
 * Only the pull requests that every run has a result for are compared, so each
 * run is measured on the same set. A partial or failed result stays in by
 * default: it has known defects, and leaving it out would raise the recall.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { pairedBootstrap, pooled, type ScoredCase } from "./util.ts";

interface Case extends ScoredCase {
  name: string;
  seconds: number;
  generative?: { inputTokens: number; outputTokens: number; calls: number };
  incomplete?: string;
  failed?: string;
}

const { values: args, positionals: labels } = parseArgs({
  allowPositionals: true,
  options: { dir: { type: "string" }, "complete-only": { type: "boolean", default: false } },
});
if (labels.length < 2) {
  console.error("usage: node --experimental-strip-types bench/compare.ts [--dir <path>] [--complete-only] <baseline-label> <label> [<label> ...]");
  process.exit(2);
}
const dir = args.dir ?? join(dirname(fileURLToPath(import.meta.url)), "results");

function load(label: string): Map<string, Case> {
  const file = [`${label}.json`, `${label}.partial.json`].map((f) => join(dir, f)).find((f) => existsSync(f));
  if (!file) throw new Error(`no ${label}.json or ${label}.partial.json in ${dir}`);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Case[] | { results: Case[] };
  // The partial file is the bare list of cases; the final file has it under "results".
  return new Map((Array.isArray(parsed) ? parsed : parsed.results).map((c) => [c.name, c]));
}

const runs = labels.map((label) => ({ label, cases: load(label) }));
const names = [...new Set(runs.flatMap((r) => [...r.cases.keys()]))];
const dropped: string[] = [];
const kept = names.filter((name) => {
  const why: string[] = [];
  const missing = runs.filter((r) => !r.cases.has(name)).map((r) => r.label);
  if (missing.length) why.push(`no result in ${missing.join(", ")}`);
  if (args["complete-only"]) {
    for (const r of runs) {
      const c = r.cases.get(name);
      if (c?.failed) why.push(`failed in ${r.label}`);
      else if (c?.incomplete) why.push(`partial in ${r.label}`);
    }
  }
  if (why.length) dropped.push(`- ${name}: ${why.join("; ")}`);
  return why.length === 0;
});

console.log(`Paired on ${kept.length} PR(s) that all ${runs.length} runs have${args["complete-only"] ? " and completed" : ""}; ${dropped.length} dropped.`);
if (dropped.length) console.log(`\nDropped:\n${dropped.join("\n")}`);
if (kept.length === 0) process.exit(1);

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const int = (x: number): string => x.toLocaleString("en-US");

const rows = runs.map((r) => {
  const cases = kept.map((name) => r.cases.get(name)!);
  const secs = cases.map((c) => c.seconds).sort((a, b) => a - b);
  // Results from before the generative counters were added have no such field. The total
  // token count includes the decision model, so it is not a substitute.
  const hasGenerative = cases.every((c) => c.generative || c.failed);
  const sum = (k: "inputTokens" | "outputTokens" | "calls"): number => cases.reduce((n, c) => n + (c.generative?.[k] ?? 0), 0);
  return {
    label: r.label,
    cases,
    quality: pooled(cases),
    completionRate: cases.filter((c) => !c.incomplete && !c.failed).length / cases.length,
    // Same median as `summarize` in run.ts.
    medianSeconds: secs[Math.floor(secs.length / 2)] ?? 0,
    generative: hasGenerative ? { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), calls: sum("calls") } : undefined,
  };
});

const head = ["Run", "PRs", "Known defects", "Caught", "Recall", "Findings", "Precision", "F1", "Completion", "Median s/PR", "Gen. input tokens", "Generated tokens", "Gen. requests", "Requests / confirmed defect"];
console.log(`\n| ${head.join(" | ")} |\n|${head.map((_, i) => (i ? "---:" : "---")).join("|")}|`);
for (const [i, r] of rows.entries()) {
  const q = r.quality;
  const g = r.generative;
  console.log(`| ${[
    i === 0 ? `${r.label} (baseline)` : r.label,
    r.cases.length,
    q.golden,
    q.caught,
    pct(q.recall),
    q.findings,
    pct(q.precision),
    pct(q.f1),
    pct(r.completionRate),
    r.medianSeconds.toFixed(1),
    g ? int(g.inputTokens) : "n/a",
    g ? int(g.outputTokens) : "n/a",
    g ? int(g.calls) : "n/a",
    g && q.caught ? (g.calls / q.caught).toFixed(1) : "n/a",
  ].join(" | ")} |`);
}

const base = rows[0]!;
const pp = (x: number): string => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;
console.log(`\nDifference versus ${base.label}, in percentage points, with a 95% interval (paired bootstrap over PRs, 2,000 samples, seed 1):\n`);
console.log("| Run | Recall | Precision | F1 | Generative tokens vs baseline |\n|---|---:|---:|---:|---:|");
for (const r of rows.slice(1)) {
  const d = pairedBootstrap(base.cases, r.cases, { samples: 2000, seed: 1 });
  const cell = (k: "recall" | "precision" | "f1"): string => `${pp(d[k].diff)} [${pp(d[k].low)}, ${pp(d[k].high)}]`;
  const tokens = (g: NonNullable<typeof r.generative>): number => g.inputTokens + g.outputTokens;
  const ratio = r.generative && base.generative && tokens(base.generative) ? `${(tokens(r.generative) / tokens(base.generative)).toFixed(2)}x` : "n/a";
  console.log(`| ${r.label} | ${cell("recall")} | ${cell("precision")} | ${cell("f1")} | ${ratio} |`);
}
if (rows.some((r) => !r.generative)) console.log("\nn/a: the result file has no generative token counts (it was written before run.ts recorded them).");
