/**
 * Evaluates the decision model alone on the Martian pull requests: can it find
 * the parts of a diff that hold a known defect, with no generative model?
 *
 *   node --experimental-strip-types bench/decision-eval.ts [--split dev|heldout] [--limit N]
 *
 * Detection never sees the known defects. For each part of each diff it asks,
 * in one request, the four general questions and the specific hypotheses whose
 * static test matches the part. Evaluation then uses the known defects twice:
 * to find which part each defect is in, and which hypothesis describes it.
 * Answers are cached on disk, so a run can stop and continue.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultConfig, makeIgnore, resolveDecision } from "../src/config.ts";
import { estimateTokens, parseDiff, renderFileDiff, splitFile } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { Router } from "../src/llm.ts";
import { redactSecrets } from "../src/prompts.ts";
import { TRIAGE_QUESTIONS } from "../src/review.ts";
import { HYPOTHESES, partText } from "./hypotheses.ts";
import { isHeldOut } from "./split.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, ".cache");
const { values: args } = parseArgs({ options: { split: { type: "string", default: "dev" }, limit: { type: "string" }, "part-tokens": { type: "string", default: "2500" }, label: { type: "string", default: "decision-eval" } } });
const PART_TOKENS = Number(args["part-tokens"]);

const decision = resolveDecision(defaultConfig(), process.env);
if (!decision) throw new Error("GEMINI_API_KEY is required");
const router = new Router([], { maxInputTokens: 1e12, maxOutputTokens: 1, maxCalls: 1e9, maxWaitSeconds: 0 }, process.env, { decision });

const cacheFile = join(CACHE, `decision-answers-${PART_TOKENS}.json`);
const answers: Record<string, Record<string, number>> = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : {};
let fresh = 0;
const latencies: number[] = [];

/** One Decisions API request, cached by its content. Waits when the per-minute limit is reached. */
async function ask(input: string, questions: Record<string, string>): Promise<Record<string, number>> {
  const id = createHash("sha256").update(JSON.stringify([input, questions])).digest("hex").slice(0, 24);
  if (answers[id]) return answers[id];
  for (let attempt = 0; attempt < 40; attempt++) {
    const t = Date.now();
    const got = await router.decideAll(input, questions);
    if (got) {
      latencies.push(Date.now() - t);
      answers[id] = got;
      if (++fresh % 20 === 0) writeFileSync(cacheFile, JSON.stringify(answers));
      return got;
    }
    if (!router.hasDecisionModel) throw new Error("the decision model stopped answering");
    await new Promise((r) => setTimeout(r, 6_000));
  }
  throw new Error("the decision model did not answer in time");
}

interface Golden { url: string; comments: { comment: string }[] }
const dir = join(CACHE, "martian", "offline", "golden_comments");
let all: Golden[] = [];
for (const f of ["cal_dot_com", "discourse", "grafana", "keycloak", "sentry"]) all.push(...(JSON.parse(readFileSync(join(dir, `${f}.json`), "utf8")) as Golden[]));
all = all.filter((g) => (args.split === "heldout" ? isHeldOut(g.url) : !isHeldOut(g.url)));
if (args.limit) all = all.slice(0, Number(args.limit));

interface PartRow { pr: string; file: string; tokens: number; general: number; specific: number; scores: Record<string, number>; defects: number[] }
interface DefectRow { pr: string; index: number; text: string; part: number | null; located: number; patterns: string[] }
const parts: PartRow[] = [];
const defects: DefectRow[] = [];
const ignored = makeIgnore(defaultConfig().ignore);
const chunked = <T>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

for (const g of all) {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(g.url)!;
  const metaPath = join(CACHE, "meta", `${m[1]}__${m[2]}__${m[3]}.json`);
  if (!existsSync(metaPath)) throw new Error(`not prefetched: ${g.url} (run bench/run.ts --suite martian --prefetch)`);
  const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { base: string; head: string };
  const repo = new Repo(join(CACHE, "repos", `${m[1]}__${m[2]}`));
  const files = parseDiff(await repo.diff(meta.base, meta.head)).filter((f) => !ignored(f.path) && !f.binary && f.status !== "deleted" && f.additions + f.deletions > 0);
  const first = parts.length;
  const mine: { row: PartRow; text: string }[] = [];
  for (const file of files) {
    for (const piece of splitFile(file, PART_TOKENS)) {
      const text = `File: ${file.path}\nNumbered lines are the new file; "+" marks added lines, "-" removed lines.\n\n${redactSecrets(renderFileDiff(piece))}`;
      // Detection: general questions and the hypotheses that apply. No known defect is in this request.
      const stat = partText(piece);
      const specific = Object.fromEntries(HYPOTHESES.filter((h) => h.applies(stat)).map((h) => [h.key, h.question]));
      const scores = await ask(text, { ...TRIAGE_QUESTIONS, ...specific });
      const row: PartRow = { pr: g.url, file: file.path, tokens: estimateTokens(text), general: Math.max(...Object.keys(TRIAGE_QUESTIONS).map((k) => scores[k]!)), specific: Math.max(0, ...Object.keys(specific).map((k) => scores[k]!)), scores, defects: [] };
      parts.push(row);
      mine.push({ row, text });
    }
  }
  // Evaluation only: where is each known defect, and which hypothesis describes it?
  const located: number[][] = g.comments.map(() => []);
  for (const { text } of mine) {
    for (const group of chunked(g.comments.map((c, i) => [i, c.comment] as const), 8)) {
      const got = await ask(text, Object.fromEntries(group.map(([i, c]) => [`d${i}`, `A reviewer reported this defect in the pull request: "${c.slice(0, 600)}". Is the code that has this defect in the diff shown? Answer no if the defect is in a different file or a different part of the code.`])));
      for (const [i] of group) located[i]!.push(got[`d${i}`]!);
    }
  }
  for (const [i, c] of g.comments.entries()) {
    const best = located[i]!.length ? Math.max(...located[i]!) : 0;
    const at = best >= 0.5 ? located[i]!.indexOf(best) : null;
    const pat = await ask(`A defect that a code reviewer reported:\n${c.comment}`, Object.fromEntries(HYPOTHESES.map((h) => [h.key, `Is the reported defect an instance of this kind of problem? "${h.question.split("?")[0]}?"`])));
    const patterns = Object.entries(pat).filter(([, p]) => p >= 0.5).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    defects.push({ pr: g.url, index: i, text: c.comment, part: at === null ? null : first + at, located: best, patterns });
    if (at !== null) parts[first + at]!.defects.push(defects.length - 1);
  }
  console.error(`  ${g.url.replace("https://github.com/", "").padEnd(58)} ${mine.length} parts, ${g.comments.length} defects, ${g.comments.filter((_, i) => Math.max(0, ...located[i]!) >= 0.5).length} located`);
}
writeFileSync(cacheFile, JSON.stringify(answers));

const total = parts.reduce((n, p) => n + p.tokens, 0);
const locatedDefects = defects.filter((d) => d.part !== null);
const score = { general: (p: PartRow) => p.general, specific: (p: PartRow) => p.specific, either: (p: PartRow) => Math.max(p.general, p.specific) };
const thresholds = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const table = Object.fromEntries(
  Object.entries(score).map(([name, fn]) => [
    name,
    thresholds.map((t) => {
      const flagged = parts.filter((p) => fn(p) >= t);
      const kept = locatedDefects.filter((d) => fn(parts[d.part!]!) >= t);
      return {
        threshold: t,
        partsFlagged: flagged.length,
        partPrecision: flagged.length ? flagged.filter((p) => p.defects.length > 0).length / flagged.length : null,
        recallOfLocated: locatedDefects.length ? kept.length / locatedDefects.length : null,
        recallOfAll: defects.length ? kept.length / defects.length : null,
        skippableTokenShare: 1 - flagged.reduce((n, p) => n + p.tokens, 0) / total,
        missed: locatedDefects.filter((d) => fn(parts[d.part!]!) < t).map((d) => `${d.pr.split("/").slice(-3).join("/")}#${d.index}: ${d.text.slice(0, 110)}`),
      };
    }),
  ]),
);
// Calibration: of the parts that got a score in a band, how many hold a known defect?
const calibration = [0, 0.1, 0.3, 0.5, 0.7, 0.9].map((lo, i, a) => {
  const hi = a[i + 1] ?? 1.01;
  const band = parts.filter((p) => score.either(p) >= lo && score.either(p) < hi);
  return { band: `${lo}-${Math.min(hi, 1)}`, parts: band.length, withDefect: band.filter((p) => p.defects.length > 0).length, rate: band.length ? band.filter((p) => p.defects.length > 0).length / band.length : null };
});
// Hypothesis-driven detection: does the classifier raise the specific hypothesis that describes the defect, on the right part?
const typed = locatedDefects.filter((d) => d.patterns.length > 0);
const hypothesis = thresholds.map((t) => ({
  threshold: t,
  defectsWithItsHypothesisRaised: typed.filter((d) => d.patterns.some((k) => (parts[d.part!]!.scores[k] ?? 0) >= t)).length,
  of: typed.length,
  hypothesesRaised: parts.reduce((n, p) => n + HYPOTHESES.filter((h) => (p.scores[h.key] ?? 0) >= t).length, 0),
  raisedThatMatchADefect: parts.reduce((n, p) => n + HYPOTHESES.filter((h) => (p.scores[h.key] ?? 0) >= t && p.defects.some((d) => defects[d]!.patterns.includes(h.key))).length, 0),
}));
latencies.sort((a, b) => a - b);
const out = {
  split: args.split, partTokens: PART_TOKENS, pullRequests: all.length, parts: parts.length, diffTokens: total,
  knownDefects: defects.length, locatedInDiff: locatedDefects.length, notLocated: defects.filter((d) => d.part === null).map((d) => `${d.pr.split("/").slice(-3).join("/")}#${d.index} (${d.located.toFixed(2)}): ${d.text.slice(0, 110)}`),
  partsWithDefect: parts.filter((p) => p.defects.length > 0).length,
  requests: router.usage.calls, inputTokens: router.usage.inputTokens, medianLatencyMs: latencies[Math.floor(latencies.length / 2)] ?? null, p90LatencyMs: latencies[Math.floor(latencies.length * 0.9)] ?? null,
  table, calibration, hypothesis,
};
mkdirSync(join(HERE, "results"), { recursive: true });
writeFileSync(join(HERE, "results", `${args.label}-${args.split}.json`), JSON.stringify({ ...out, partRows: parts, defectRows: defects }, null, 1));
const brief = (rows: (typeof table)[string]) => rows.map((r) => `  t=${r.threshold.toFixed(2)}  flagged ${String(r.partsFlagged).padStart(4)}/${parts.length}  part-precision ${(r.partPrecision ?? 0).toFixed(2)}  recall(located) ${(r.recallOfLocated ?? 0).toFixed(2)}  recall(all) ${(r.recallOfAll ?? 0).toFixed(2)}  skippable ${(r.skippableTokenShare * 100).toFixed(0)}%`).join("\n");
console.log(`${all.length} PRs, ${parts.length} parts, ${total} diff tokens; ${defects.length} known defects, ${locatedDefects.length} located in the diff; ${out.partsWithDefect} parts hold a defect`);
console.log(`requests ${out.requests} (new ${fresh}), input tokens ${out.inputTokens}, latency median ${out.medianLatencyMs} ms, p90 ${out.p90LatencyMs} ms`);
for (const k of Object.keys(table)) console.log(`\n${k} questions:\n${brief(table[k]!)}`);
console.log(`\ncalibration (either): ${calibration.map((c) => `${c.band}: ${c.withDefect}/${c.parts}`).join("  ")}`);
console.log(`\nhypothesis-driven:\n${hypothesis.map((h) => `  t=${h.threshold.toFixed(2)}  defects with their own hypothesis raised ${h.defectsWithItsHypothesisRaised}/${h.of}   hypotheses raised ${h.hypothesesRaised}, of which match a defect ${h.raisedThatMatchADefect}`).join("\n")}`);
