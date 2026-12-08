/**
 * Benchmark runner.
 *
 *   node --experimental-strip-types bench/run.ts --suite local
 *   node --experimental-strip-types bench/run.ts --suite martian --limit 10
 *
 * Options: --label <name>  --no-context  --no-verify  --only <substring>
 *          --min-confidence <0..1>  --prefetch (martian: download the commits only)
 *          --split dev|heldout|all  (martian: use only that part of the pull requests; applied before --limit)
 *          --set key=value  (repeatable: set a config field by dotted path, e.g. --set detectPasses=2 --set decision.skipBelow=0.15)
 *
 * Uses whichever provider keys are in the environment, exactly as the Action does.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { defaultConfig, makeIgnore, resolveDecision, resolveProviders, type Config } from "../src/config.ts";
import { parseDiff } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { Router, extractJson } from "../src/llm.ts";
import { review } from "../src/review.ts";
import type { Finding } from "../src/types.ts";
import { makeRepo } from "../test/helpers.ts";
import { CASES } from "./cases.ts";
import { isHeldOut } from "./split.ts";
import { applyOverrides } from "./util.ts";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, ".cache");

const { values: args } = parseArgs({
  options: {
    suite: { type: "string", default: "local" },
    label: { type: "string" },
    limit: { type: "string" },
    only: { type: "string" },
    "no-context": { type: "boolean", default: false },
    "no-verify": { type: "boolean", default: false },
    "min-confidence": { type: "string" },
    gate: { type: "string" },
    "no-decision": { type: "boolean", default: false },
    "lookup-rounds": { type: "string" },
    "chunk-tokens": { type: "string" },
    passes: { type: "string" },
    "no-triage": { type: "boolean", default: false },
    /** The detector is not called for a part of the diff that the classifier scores below this. */
    "skip-below": { type: "string" },
    /** Spending profile and the cap in US dollars for each review. Paid models need both. */
    profile: { type: "string" },
    "max-usd": { type: "string" },
    /** "model" asks a generative model; "decision" asks the decision model about each pair. */
    judge: { type: "string", default: "model" },
    /** Use only the providers with these names, e.g. "gemini,groq" (first models only) or "groq,groq:qwen/qwen3.8-27b". */
    providers: { type: "string" },
    prefetch: { type: "boolean", default: false },
    /** Continue a run with the same label: keep its finished cases, run the rest. For daily quotas. */
    resume: { type: "boolean", default: false },
    /** Martian only: "dev" leaves out the held-out pull requests, "heldout" keeps only those. */
    split: { type: "string", default: "all" },
    /** key=value for a config field by dotted path. Applied after the other flags. */
    set: { type: "string", multiple: true },
  },
});
if (!["dev", "heldout", "all"].includes(args.split)) throw new Error(`--split must be dev, heldout or all, got "${args.split}"`);
// Applied once to a throwaway config, so a wrong key is reported one time and not for each case.
const overrides = applyOverrides(defaultConfig(), args.set ?? [], (m) => console.error(`warning: ${m}`));

interface CaseResult {
  name: string;
  golden: number;
  findings: { file: string; line: number; severity: string; category: string; title: string; confidence: number; screen?: number; source: string; matched: boolean }[];
  /** US dollars spent on paid models. */
  costUsd?: number;
  /** Use of the generative models only. */
  generative?: { inputTokens: number; outputTokens: number; calls: number };
  /** The case threw before it gave a result. It counts as zero defects found. */
  failed?: string;
  /**
   * Indices of the known defects that were alive after each stage:
   * some candidate described it, the candidate passed the decision gate, and it was published.
   */
  stages?: { detected: number[]; gated: number[]; published: number[] };
  /** Golden issues that some finding matched. */
  caught: number;
  seconds: number;
  inputTokens: number;
  outputTokens: number;
  calls: number;
  candidates: number;
  rejected: number;
  ungrounded: number;
  lookups: number;
  /** Candidates the pipeline dropped, with whether each was in fact a known bug. */
  dropped: { file: string; line: number; title: string; verdict: string; confidence: number; screen?: number; wasReal?: boolean }[];
  incomplete?: string;
  providers: string[];
}

function config(): Config {
  const cfg = defaultConfig();
  cfg.maxComments = 50;
  if (args["no-context"]) cfg.context.enabled = false;
  if (args["min-confidence"]) cfg.minConfidence = Number(args["min-confidence"]);
  if (args.gate) cfg.decision.gate = Number(args.gate);
  if (args["no-decision"]) cfg.decision.enabled = false;
  if (args["lookup-rounds"]) cfg.maxLookupRounds = Number(args["lookup-rounds"]);
  if (args["chunk-tokens"]) cfg.detectChunkTokens = Number(args["chunk-tokens"]);
  if (args.passes) cfg.detectPasses = Number(args.passes);
  if (args["no-triage"]) cfg.decision.triage = false;
  if (args["skip-below"]) cfg.decision.skipBelow = Number(args["skip-below"]);
  if (args.profile === "budget" || args.profile === "quality") cfg.budget = { profile: args.profile, maxUsdPerReview: Number(args["max-usd"] ?? 0), maxUsdPerPr: Number(args["max-usd"] ?? 0) };
  applyOverrides(cfg, args.set ?? []);
  return cfg;
}

function newRouter(cfg: Config): Router {
  const providers = resolveProviders(cfg, process.env).filter((p) => !args.providers || args.providers.split(",").includes(p.name));
  if (providers.length === 0) throw new Error("no provider key in the environment (GEMINI_API_KEY, CEREBRAS_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY or MICRONIT_OLLAMA=1)");
  return new Router(providers, { maxInputTokens: cfg.limits.maxInputTokensPerRun, maxOutputTokens: cfg.limits.maxOutputTokensPerRun, maxCalls: cfg.limits.maxCallsPerRun, maxWaitSeconds: 900, maxUsd: cfg.budget.maxUsdPerReview, paidFirst: cfg.budget.profile === "quality" }, process.env, {
    log: (m) => process.env.MICRONIT_BENCH_VERBOSE && console.error(`    ${m}`),
    decision: resolveDecision(cfg, process.env),
  });
}

async function reviewOne(repo: Repo, base: string, head: string, title: string, description: string) {
  const cfg = config();
  const router = newRouter(cfg);
  const ignored = makeIgnore(cfg.ignore);
  const files = parseDiff(await repo.diff(base, head)).filter((f) => !ignored(f.path));
  const started = Date.now();
  const result = await review({ repo, headRef: head, files, title, description, config: cfg, router, skipVerify: args["no-verify"] , log: (m) => process.env.MICRONIT_BENCH_VERBOSE && console.error(`    ${m}`) });
  return { result, router, files, seconds: (Date.now() - started) / 1000 };
}

// ---------------------------------------------------------------- local suite

async function runLocal(): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  const cases = CASES.filter((c) => !args.only || c.name.includes(args.only));
  for (const c of cases) {
    const { dir, shas } = makeRepo([c.base, c.head]);
    const { result, router, seconds } = await reviewOne(new Repo(dir), shas[0]!, shas[1]!, c.title, "");
    // Resolve each bug's line from its text in the head version.
    const bugLines = c.bugs.map((b) => {
      const lines = (c.head[b.file] ?? "").split("\n");
      const idx = lines.findIndex((l) => l.includes(b.at.trim()));
      if (idx < 0) throw new Error(`case ${c.name}: bug anchor not found in ${b.file}`);
      return { file: b.file, line: idx + 1 };
    });
    const hit = new Set<number>();
    const findings = result.findings.map((f) => {
      const i = bugLines.findIndex((b) => b.file === f.file && f.startLine - 4 <= b.line && b.line <= f.line + 4);
      if (i >= 0) hit.add(i);
      return { file: f.file, line: f.line, severity: f.severity, category: f.category, title: f.title, confidence: f.confidence, screen: f.screen, source: f.source, matched: i >= 0 };
    });
    const dropped = result.rejected.map((r) => ({ file: r.finding.file, line: r.finding.line, title: r.finding.title, verdict: r.verdict, confidence: r.confidence, screen: r.screen, wasReal: bugLines.some((b) => b.file === r.finding.file && r.finding.startLine - 4 <= b.line && b.line <= r.finding.line + 4) }));
    out.push(record(c.name, c.bugs.length, findings, hit.size, seconds, router, result.stats, dropped));
    progress(out.at(-1)!);
  }
  return out;
}

// -------------------------------------------------------------- martian suite

interface Golden {
  pr_title: string;
  url: string;
  comments: { comment: string; severity: string; category?: string }[];
}

async function ghJson<T>(path: string): Promise<T> {
  const { stdout } = await exec("gh", ["api", path], { maxBuffer: 32 * 1024 * 1024 });
  return JSON.parse(stdout) as T;
}

async function preparePr(url: string): Promise<{ repo: Repo; base: string; head: string; title: string; body: string }> {
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  if (!m) throw new Error(`unsupported URL ${url}`);
  const [, owner, name, num] = m as unknown as [string, string, string, string];
  const metaPath = join(CACHE, "meta", `${owner}__${name}__${num}.json`);
  let meta: { base: string; head: string; title: string; body: string };
  if (existsSync(metaPath)) meta = JSON.parse(readFileSync(metaPath, "utf8"));
  else {
    const pr = await ghJson<{ title: string; body: string | null; base: { sha: string }; head: { sha: string } }>(`repos/${owner}/${name}/pulls/${num}`);
    const cmp = await ghJson<{ merge_base_commit: { sha: string } }>(`repos/${owner}/${name}/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`);
    meta = { base: cmp.merge_base_commit.sha, head: pr.head.sha, title: pr.title, body: pr.body ?? "" };
    mkdirSync(dirname(metaPath), { recursive: true });
    writeFileSync(metaPath, JSON.stringify(meta));
  }
  const dir = join(CACHE, "repos", `${owner}__${name}`);
  const repo = new Repo(dir);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    await repo.run(["init", "--bare", "--quiet", "."]);
  }
  for (const sha of [meta.base, meta.head]) {
    if (await repo.resolve(sha)) continue;
    await exec("git", ["fetch", "--quiet", "--no-tags", "--depth=1", `https://github.com/${owner}/${name}.git`, sha], { cwd: dir, timeout: 900_000 });
  }
  return { repo, ...meta };
}

const JUDGE_SYSTEM = `You are evaluating an AI code review tool. You are given the golden (expected) issues for a pull request and the tool's findings.
For each finding, decide whether it identifies the SAME underlying issue as one of the golden issues. Accept semantic matches: different wording is fine if it is the same problem in the same code. A finding about a different problem, even in the same function, is not a match.
Respond with ONLY a JSON object: {"matches":[{"finding":<finding number>,"golden":<golden number or null>,"reasoning":"brief"}]} with one entry per finding.`;

/**
 * Judge that uses no generative quota: one yes/no question for each pair of
 * finding and known defect. A finding matches the defect with the highest
 * probability, if that probability is 0.5 or more.
 */
async function judgeByDecision(router: Router, golden: Golden, findings: Finding[]): Promise<(number | null)[]> {
  const out: (number | null)[] = [];
  for (const f of findings) {
    let best: number | null = null;
    let bestP = 0.5;
    for (const [gi, g] of golden.comments.entries()) {
      let p: number | undefined;
      for (let attempt = 0; attempt < 8 && p === undefined; attempt++) {
        p = await router.decide(`Known defect, confirmed by a human reviewer:\n${g.comment}\n\nFinding from a review tool:\n[${f.file}:${f.line}] ${f.title}\n${f.body}`, "Do the finding and the known defect describe the same underlying problem in the same code? Answer no if they are about different problems, even in the same file.");
        if (p === undefined) await new Promise((r) => setTimeout(r, 8_000));
      }
      if (p === undefined) throw new Error("decision judge did not answer");
      if (p >= bestP) [best, bestP] = [gi, p];
    }
    out.push(best);
  }
  return out;
}

async function judge(router: Router, golden: Golden, findings: Finding[]): Promise<(number | null)[]> {
  if (findings.length === 0) return [];
  if (args.judge === "decision") return judgeByDecision(router, golden, findings);
  const user = `Golden issues:\n${golden.comments.map((c, i) => `G${i + 1}. ${c.comment}`).join("\n")}\n\nTool findings:\n${findings.map((f, i) => `F${i + 1}. [${f.file}:${f.line}] ${f.title}\n${f.body}`).join("\n\n")}`;
  const res = await router.chat({ messages: [{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: user }], schema: { name: "judge", schema: { type: "object" } }, stage: "verify", maxOutputTokens: 1500 });
  const parsed = extractJson(res.text) as { matches?: { finding?: unknown; golden?: unknown }[] } | undefined;
  const out: (number | null)[] = findings.map(() => null);
  for (const m of parsed?.matches ?? []) {
    const fi = Number(String(m.finding).replace(/\D/g, "")) - 1;
    const gi = m.golden === null || m.golden === undefined ? NaN : Number(String(m.golden).replace(/\D/g, "")) - 1;
    if (fi >= 0 && fi < findings.length && gi >= 0 && gi < golden.comments.length) out[fi] = gi;
  }
  return out;
}

async function runMartian(): Promise<CaseResult[]> {
  const dir = join(CACHE, "martian", "offline", "golden_comments");
  if (!existsSync(dir)) throw new Error(`dataset missing: git clone --depth=1 https://github.com/withmartian/code-review-benchmark ${join(CACHE, "martian")}`);
  let all: Golden[] = [];
  for (const f of ["cal_dot_com", "discourse", "grafana", "keycloak", "sentry"]) all.push(...(JSON.parse(readFileSync(join(dir, `${f}.json`), "utf8")) as Golden[]));
  if (args.only) all = all.filter((g) => g.url.includes(args.only!));
  if (args.split !== "all") all = all.filter((g) => isHeldOut(g.url) === (args.split === "heldout"));
  // Interleave projects so a small --limit still covers every language.
  const byProject = new Map<string, Golden[]>();
  for (const g of all) {
    const key = g.url.split("/")[4]!.split("-")[0]!;
    byProject.set(key, [...(byProject.get(key) ?? []), g]);
  }
  const ordered: Golden[] = [];
  for (let i = 0; ordered.length < all.length; i++) for (const list of byProject.values()) if (list[i]) ordered.push(list[i]!);
  const selected = ordered.slice(0, args.limit ? Number(args.limit) : undefined);

  const out: CaseResult[] = [];
  if (args.prefetch) {
    for (const g of selected) {
      try {
        const pr = await preparePr(g.url);
        const files = parseDiff(await pr.repo.diff(pr.base, pr.head));
        console.error(`  ${g.url.replace("https://github.com/", "").padEnd(60)} ${files.length} files, +${files.reduce((n, f) => n + f.additions, 0)}`);
      } catch (e) {
        console.error(`  ${g.url}: failed: ${(e as Error).message.slice(0, 160)}`);
      }
    }
    return out;
  }
  const judgeRouter = args.judge === "decision"
    ? new Router([], { maxInputTokens: 1e9, maxOutputTokens: 1, maxCalls: 1e6, maxWaitSeconds: 0 }, process.env, { decision: resolveDecision(defaultConfig(), process.env) })
    : newRouter(config());
  const kept = new Map<string, CaseResult>();
  const partialFile = join(HERE, "results", `${args.label ?? args.suite}.partial.json`);
  if (args.resume && existsSync(partialFile)) {
    for (const r of JSON.parse(readFileSync(partialFile, "utf8")) as CaseResult[]) if (!r.failed && !r.incomplete) kept.set(r.name, r);
    console.error(`  resume: ${kept.size} finished case(s) kept`);
  }
  for (const g of selected) {
    const name = g.url.replace("https://github.com/", "");
    if (kept.has(name)) {
      out.push(kept.get(name)!);
      progress(out.at(-1)!);
      continue;
    }
    try {
      const pr = await preparePr(g.url);
      const { result, router, seconds } = await reviewOne(pr.repo, pr.base, pr.head, pr.title, pr.body);
      const matches = await judge(judgeRouter, g, result.findings);
      const findings = result.findings.map((f, i) => ({ file: f.file, line: f.line, severity: f.severity, category: f.category, title: f.title, confidence: f.confidence, screen: f.screen, source: f.source, matched: matches[i] !== null && matches[i] !== undefined }));
      const caught = new Set(matches.filter((x): x is number => x !== null)).size;
      // Were any dropped candidates real? Ask the same judge, so the verifier's misses are visible.
      const droppedMatches = await judge(judgeRouter, g, result.rejected.map((r) => r.finding)).catch(() => []);
      const dropped = result.rejected.map((r, i) => ({ file: r.finding.file, line: r.finding.line, title: r.finding.title, verdict: r.verdict, confidence: r.confidence, screen: r.screen, wasReal: droppedMatches[i] !== null && droppedMatches[i] !== undefined }));
      const idx = (list: (number | null)[]): number[] => [...new Set(list.filter((x): x is number => x !== null && x !== undefined))].sort((a, b) => a - b);
      const published = idx(matches);
      const gated = idx([...published, ...droppedMatches.filter((_, i) => result.rejected[i]!.verdict !== "screened")]);
      const detected = idx([...gated, ...droppedMatches]);
      out.push({ ...record(name, g.comments.length, findings, caught, seconds, router, result.stats, dropped), stages: { detected, gated, published } });
      progress(out.at(-1)!);
      if (args.resume && /quota|no provider can take|rate limited beyond/.test(result.stats.incomplete ?? "")) {
        // The quota is used. More cases would only be partial; run again with --resume later.
        console.error(`  stopped: ${result.stats.incomplete!.slice(0, 120)}`);
        break;
      }
    } catch (e) {
      // A case that fails still has known defects. Leaving it out would raise the reported recall.
      const failed = (e as Error).message.slice(0, 200);
      console.error(`  ${name}: failed: ${failed}`);
      out.push({ name, golden: g.comments.length, findings: [], caught: 0, seconds: 0, inputTokens: 0, outputTokens: 0, calls: 0, candidates: 0, rejected: 0, ungrounded: 0, lookups: 0, dropped: [], providers: [], failed });
      progress(out.at(-1)!);
    }
  }
  return out;
}

// -------------------------------------------------------------------- report

function record(name: string, golden: number, findings: CaseResult["findings"], caught: number, seconds: number, router: Router, stats: { candidates: number; rejected: number; ungrounded: number; lookups: number; incomplete?: string }, dropped: CaseResult["dropped"]): CaseResult {
  return { name, golden, findings, caught, seconds, lookups: stats.lookups, dropped, inputTokens: router.usage.inputTokens, outputTokens: router.usage.outputTokens, calls: router.usage.calls, candidates: stats.candidates, rejected: stats.rejected, ungrounded: stats.ungrounded, incomplete: stats.incomplete, providers: [...router.perProvider.keys()], costUsd: router.costUsd, generative: [...router.perProvider].filter(([k]) => !k.includes("decision")).reduce((n, [, u]) => ({ inputTokens: n.inputTokens + u.inputTokens, outputTokens: n.outputTokens + u.outputTokens, calls: n.calls + u.calls }), { inputTokens: 0, outputTokens: 0, calls: 0 }) };
}

const partial: CaseResult[] = [];

function progress(r: CaseResult): void {
  // Keep what has been measured even if the run is interrupted or the quota runs out.
  partial.push(r);
  mkdirSync(join(HERE, "results"), { recursive: true });
  writeFileSync(join(HERE, "results", `${args.label ?? args.suite}.partial.json`), JSON.stringify(partial, null, 1));
  const fp = r.findings.filter((f) => !f.matched).length;
  console.error(`  ${r.name.padEnd(46)} caught ${r.caught}/${r.golden}  fp ${fp}  ${r.seconds.toFixed(0)}s  ${(r.inputTokens + r.outputTokens).toLocaleString("en-US")} tok${r.incomplete ? "  PARTIAL" : ""}`);
}

function summarize(results: CaseResult[]) {
  const golden = results.reduce((n, r) => n + r.golden, 0);
  const caught = results.reduce((n, r) => n + r.caught, 0);
  const findings = results.reduce((n, r) => n + r.findings.length, 0);
  const tp = results.reduce((n, r) => n + r.findings.filter((f) => f.matched).length, 0);
  const clean = results.filter((r) => r.golden === 0);
  const precision = findings ? tp / findings : 1;
  const recall = golden ? caught / golden : 1;
  const secs = results.map((r) => r.seconds).sort((a, b) => a - b);
  const tokens = results.map((r) => r.inputTokens + r.outputTokens);
  return {
    cases: results.length,
    golden,
    findings,
    truePositives: tp,
    falsePositives: findings - tp,
    precision,
    recall,
    f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
    cleanCases: clean.length,
    /** Share of clean pull requests that received at least one comment. */
    cleanFalsePositiveRate: clean.length ? clean.filter((r) => r.findings.length > 0).length / clean.length : null,
    commentsPerPr: results.length ? findings / results.length : 0,
    medianSeconds: secs[Math.floor(secs.length / 2)] ?? 0,
    p90Seconds: secs[Math.floor(secs.length * 0.9)] ?? 0,
    meanTokensPerPr: tokens.length ? Math.round(tokens.reduce((a, b) => a + b, 0) / tokens.length) : 0,
    meanCallsPerPr: results.length ? results.reduce((n, r) => n + r.calls, 0) / results.length : 0,
    /** Tokens and requests of the generative models only: the decision model is counted apart. */
    generativeInputTokens: results.reduce((n, r) => n + (r.generative?.inputTokens ?? 0), 0),
    generatedTokens: results.reduce((n, r) => n + (r.generative?.outputTokens ?? 0), 0),
    generativeRequests: results.reduce((n, r) => n + (r.generative?.calls ?? 0), 0),
    decisionRequests: results.reduce((n, r) => n + r.calls - (r.generative?.calls ?? r.calls), 0),
    requestsPerConfirmedDefect: caught ? results.reduce((n, r) => n + (r.generative?.calls ?? 0), 0) / caught : null,
    generatedTokensPerConfirmedDefect: caught ? results.reduce((n, r) => n + (r.generative?.outputTokens ?? 0), 0) / caught : null,
    completionRate: results.length ? results.filter((r) => !r.incomplete && !r.failed).length / results.length : 0,
    candidates: results.reduce((n, r) => n + r.candidates, 0),
    rejectedByVerifier: results.reduce((n, r) => n + r.rejected, 0),
    ungrounded: results.reduce((n, r) => n + r.ungrounded, 0),
    lookups: results.reduce((n, r) => n + r.lookups, 0),
    /** Real bugs that detection found and a later stage threw away. */
    realDropped: results.reduce((n, r) => n + r.dropped.filter((d) => d.wasReal).length, 0),
    partialRuns: results.filter((r) => r.incomplete).length,
    failedRuns: results.filter((r) => r.failed).length,
    /** Where known defects are lost, over the runs that finished. Each number is defects still alive after the stage. */
    survival: (() => {
      const done = results.filter((r) => r.stages && !r.incomplete && !r.failed);
      const sum = (k: "detected" | "gated" | "published"): number => done.reduce((n, r) => n + r.stages![k].length, 0);
      const known = done.reduce((n, r) => n + r.golden, 0);
      const found = done.reduce((n, r) => n + r.findings.length, 0);
      const right = done.reduce((n, r) => n + r.findings.filter((f) => f.matched).length, 0);
      return { finishedRuns: done.length, knownDefects: known, detected: sum("detected"), passedGate: sum("gated"), published: sum("published"), precision: found ? right / found : null, recall: known ? sum("published") / known : null };
    })(),
    costUsdPerPr: results.length ? results.reduce((n, r) => n + (r.costUsd ?? 0), 0) / results.length : 0,
    /** Dollars spent for each known defect that was found. Null when nothing was spent or found. */
    costUsdPerConfirmedDefect: caught && results.some((r) => r.costUsd) ? results.reduce((n, r) => n + (r.costUsd ?? 0), 0) / caught : null,
  };
}

const started = new Date().toISOString();
const results = args.suite === "martian" ? await runMartian() : await runLocal();
const summary = summarize(results);
const label = args.label ?? `${args.suite}-${started.slice(0, 16).replace(/[:T]/g, "")}`;
const providers = resolveProviders(config(), process.env).map((p) => `${p.name}:${p.model}`);
mkdirSync(join(HERE, "results"), { recursive: true });
writeFileSync(join(HERE, "results", `${label}.json`), JSON.stringify({ label, suite: args.suite, started, providers, options: { context: !args["no-context"], verify: !args["no-verify"], minConfidence: config().minConfidence, split: args.suite === "martian" ? args.split : undefined, set: overrides }, summary, results }, null, 2));
console.log(JSON.stringify({ label, providers, ...summary }, null, 2));
