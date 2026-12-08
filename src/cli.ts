#!/usr/bin/env node
import { parseArgs } from "node:util";
import { makeIgnore, resolveDecision, resolveProviders } from "./config.ts";
import { parseDiff } from "./diff.ts";
import { Repo } from "./git.ts";
import { Router } from "./llm.ts";
import { review } from "./review.ts";
import { loadConfig } from "./run.ts";

const HELP = `micronit - review a local branch with the same pipeline the GitHub Action uses

Usage: micronit review [options]

  --repo <dir>     repository to review (default: current directory)
  --base <ref>     base branch or commit (default: origin/HEAD, else main/master)
  --head <ref>     commit to review (default: HEAD)
  --json           print findings as JSON
  --show-rejected  also print candidates the verifier turned down
  --verbose        log progress to stderr

Needs one provider key in the environment (GEMINI_API_KEY, CEREBRAS_API_KEY,
GROQ_API_KEY or OPENROUTER_API_KEY), or MICRONIT_OLLAMA=1 for a local Ollama.
Reads committed content only: uncommitted changes are not reviewed.`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string", default: "." },
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      json: { type: "boolean", default: false },
      "show-rejected": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help || positionals[0] !== "review") {
    console.log(HELP);
    return values.help ? 0 : 2;
  }
  const repo = new Repo(values.repo);
  const log = values.verbose ? (m: string) => console.error(`[micronit] ${m}`) : () => {};

  const head = await repo.resolve(values.head);
  if (!head) throw new Error(`cannot resolve head "${values.head}"`);
  let base: string | undefined;
  for (const ref of values.base ? [values.base] : ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    base = await repo.resolve(ref);
    if (base) break;
  }
  if (!base) throw new Error("cannot find a base ref; pass --base");
  const mergeBase = await repo.mergeBase(base, head);

  const cfg = await loadConfig(repo, base);
  const ignored = makeIgnore(cfg.ignore);
  const files = parseDiff(await repo.diff(mergeBase, head)).filter((f) => !ignored(f.path));
  const providers = resolveProviders(cfg, process.env);
  if (providers.length === 0) console.error("micronit: no provider key found; running deterministic checks only");
  const router = new Router(
    providers,
    { maxInputTokens: cfg.limits.maxInputTokensPerRun, maxOutputTokens: cfg.limits.maxOutputTokensPerRun, maxCalls: cfg.limits.maxCallsPerRun, maxWaitSeconds: cfg.limits.maxWaitSeconds, maxUsd: cfg.budget.maxUsdPerReview, paidFirst: cfg.budget.profile === "quality" },
    process.env,
    { log, decision: resolveDecision(cfg, process.env) },
  );
  const subject = (await repo.run(["log", "-1", "--format=%s%n%n%b", head])).stdout;
  const [title = "", ...rest] = subject.split("\n");
  const result = await review({ repo, headRef: head, files, title, description: rest.join("\n").trim(), config: cfg, router, log });

  if (values.json) {
    console.log(JSON.stringify({ findings: result.findings, rejected: values["show-rejected"] ? result.rejected : undefined, stats: result.stats, usage: router.usage }, null, 2));
    return 0;
  }
  for (const f of result.findings) {
    console.log(`\n${f.file}:${f.line}  [${f.severity} · ${f.category}${f.source === "static" ? ` · ${f.rule}` : ` · ${Math.round(f.confidence * 100)}%`}]\n  ${f.title}\n  ${f.body.replace(/\n+/g, "\n  ")}`);
  }
  if (values["show-rejected"])
    for (const r of result.rejected) console.log(`\n(rejected: ${r.verdict} ${r.confidence.toFixed(2)}) ${r.finding.file}:${r.finding.line} ${r.finding.title}\n  ${r.reasoning}`);
  const s = result.stats;
  console.log(
    `\n${result.findings.length} finding(s) · ${s.filesReviewed} file(s) · ${s.candidates} candidate(s), ${s.rejected} rejected, ${s.ungrounded} ungrounded · ${router.usage.calls} call(s), ${(router.usage.inputTokens + router.usage.outputTokens).toLocaleString("en-US")} tokens`,
  );
  if (s.incomplete) console.log(`partial: ${s.incomplete}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: Error) => {
    console.error(`micronit: ${e.message}`);
    process.exit(1);
  },
);
