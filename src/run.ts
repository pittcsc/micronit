import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalDecision } from "./approve.ts";
import { ConfigError, makeIgnore, parseConfig, resolveDecision, resolveProviders, type Config } from "./config.ts";
import { parseDiff } from "./diff.ts";
import { Repo } from "./git.ts";
import { GitHubError, type GitHub, type ReviewComment } from "./github.ts";
import { BudgetExceeded, NoProviderAvailable, Router } from "./llm.ts";
import { addressedReply, formatAnnotations, formatComment, isAddressed, formatSummary, ownThreads, readState, withoutDuplicates, type RunState } from "./publish.ts";
import { isFixed, review } from "./review.ts";
import { hintsFromSarif } from "./static.ts";
import type { Finding } from "./types.ts";
import { formatWalkthrough, walkthrough } from "./walkthrough.ts";

export const CONFIG_PATHS = [".micronit.yml", ".micronit.yaml", ".github/micronit.yml"];

export interface RunOptions {
  gh: GitHub;
  prNumber: number;
  env: NodeJS.ProcessEnv;
  serverUrl: string;
  token: string;
  /** Path to a SARIF file from an earlier analyzer step. */
  sarifPath?: string;
  /** Review even if this commit was already reviewed. */
  force?: boolean;
  /** Receives workflow-command lines and the step summary when the token cannot write to the pull request. */
  emit?: (annotations: string[], summary: string) => void;
  /** Replaces the network fetch in tests. */
  fetchCommits?: typeof fetchCommits;
  log: (msg: string) => void;
}

export interface RunOutcome {
  status: "reviewed" | "skipped";
  /** True when the token was read-only and findings went to annotations instead of comments. */
  readOnly?: boolean;
  reason?: string;
  posted: number;
  resolved: number;
  findings: Finding[];
}

/**
 * Fetches the given commits into a bare repository in a temp directory.
 *
 * A bare repository has no working tree, so no file from the pull request is
 * ever written to disk as a file, let alone executed. The token is passed to
 * git through environment-scoped config: it is not written to any config file
 * and does not appear in the process arguments.
 */
export async function fetchCommits(serverUrl: string, repository: string, token: string, shas: string[]): Promise<{ repo: Repo; dir: string; missing: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "micronit-"));
  const repo = new Repo(dir);
  await repo.run(["init", "--bare", "--quiet", "."]);
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
  };
  const url = `${serverUrl}/${repository}.git`;
  const missing: string[] = [];
  for (const sha of shas) {
    await new Promise<void>((resolve) => {
      execFile("git", ["-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags", "--depth=1", url, sha], { cwd: dir, env, timeout: 300_000 }, (err) => {
        if (err) missing.push(sha);
        resolve();
      });
    });
  }
  return { repo, dir, missing };
}

/** Reads the first config file that exists at `ref`. */
export async function loadConfig(repo: Repo, ref: string): Promise<Config> {
  for (const path of CONFIG_PATHS) {
    const text = await repo.show(ref, path, 100_000);
    if (text !== undefined) return parseConfig(text);
  }
  return parseConfig(undefined);
}

export async function runOnPullRequest(o: RunOptions): Promise<RunOutcome> {
  const { gh, log } = o;
  const none = (reason: string): RunOutcome => ({ status: "skipped", reason, posted: 0, resolved: 0, findings: [] });

  const pr = await gh.getPull(o.prNumber);
  if (pr.state !== "open") return none("pull request is not open");

  const [self, issueComments] = await Promise.all([gh.viewer(), gh.listIssueComments(pr.number)]);
  const summary = issueComments.filter((c) => c.author === self).find((c) => readState(c.body));
  const prev = summary ? readState(summary.body) : undefined;
  // A run that did not finish does not count: the same commit is reviewed again.
  if (prev?.sha === pr.headSha && !prev.partial && !o.force) return none(`commit ${pr.headSha.slice(0, 7)} was already reviewed`);

  const mergeBase = await gh.mergeBase(pr.baseSha, pr.headSha);
  // Only what changed since the last complete review can be left out of this one.
  const since = prev?.base;
  const wanted = [pr.headSha, mergeBase, pr.baseSha, ...(since ? [since] : [])];
  const { repo, dir, missing } = await (o.fetchCommits ?? fetchCommits)(o.serverUrl, `${gh.owner}/${gh.repo}`, o.token, [...new Set(wanted)]);
  try {
    if (missing.includes(pr.headSha) || missing.includes(mergeBase)) throw new Error("could not fetch the pull request commits");

    // Configuration comes from the base branch. A pull request cannot change the
    // rules it is reviewed under, switch providers, or raise its own budget.
    let cfg: Config;
    try {
      cfg = await loadConfig(repo, missing.includes(pr.baseSha) ? mergeBase : pr.baseSha);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      log(`configuration error: ${e.message}`);
      throw new Error(`.micronit.yml on the base branch is invalid: ${e.message}`);
    }

    if (pr.draft && cfg.skipDrafts) return none("draft pull request");
    if (cfg.skipAuthors.includes(pr.author)) return none(`author ${pr.author} is in skip_authors`);

    const ignored = makeIgnore(cfg.ignore);
    const allFiles = parseDiff(await repo.diff(mergeBase, pr.headSha));
    const files = allFiles.filter((f) => !ignored(f.path));
    const byPath = new Map(files.map((f) => [f.path, f]));

    // Incremental: after the first review, only files touched since then are searched again.
    let focus: Set<string> | undefined;
    if (since && since !== pr.headSha && !missing.includes(since)) {
      focus = new Set((await repo.changedPaths(since, pr.headSha)).filter((p) => byPath.has(p)));
      log(`incremental review: ${focus.size} file(s) changed since ${since.slice(0, 7)}`);
    }

    const spent = prev?.tokens ?? 0;
    const remainingForPr = cfg.limits.maxTokensPerPr - spent;
    const providers = remainingForPr > 0 ? resolveProviders(cfg, o.env) : [];
    const router = new Router(
      providers,
      {
        maxInputTokens: Math.max(0, Math.min(cfg.limits.maxInputTokensPerRun, remainingForPr)),
        maxOutputTokens: cfg.limits.maxOutputTokensPerRun,
        maxCalls: cfg.limits.maxCallsPerRun,
        maxWaitSeconds: cfg.limits.maxWaitSeconds,
        // The cap for this run is the smaller of the review cap and what the pull request has left.
        maxUsd: Math.max(0, Math.min(cfg.budget.maxUsdPerReview, cfg.budget.maxUsdPerPr - (prev?.usd ?? 0))),
        paidFirst: cfg.budget.profile === "quality",
      },
      o.env,
      { log, decision: remainingForPr > 0 && providers.length > 0 ? resolveDecision(cfg, o.env) : undefined },
    );
    log(providers.length ? `providers: ${providers.map((p) => `${p.name} (${p.model})`).join(" -> ")}` : "no LLM provider available");

    let extraHints: Finding[] = [];
    if (o.sarifPath) {
      try {
        extraHints = hintsFromSarif(await readFile(o.sarifPath, "utf8"), files);
        log(`SARIF: ${extraHints.length} hint(s) on added lines`);
      } catch (e) {
        log(`could not read SARIF file: ${(e as Error).message}`);
      }
    }

    const result = await review({ repo, headRef: pr.headSha, files, focus, title: pr.title, description: pr.body, config: cfg, router, extraHints, log });
    const capMsg = `this pull request reached its token cap (${cfg.limits.maxTokensPerPr.toLocaleString("en-US")} tokens, set by limits.max_tokens_per_pr)`;
    if (remainingForPr <= 0) result.stats.incomplete = `${capMsg}; only deterministic checks ran`;
    // The run budget was the PR's remaining allowance, so name the real cause.
    else if (result.stats.incomplete?.includes("token budget") && remainingForPr < cfg.limits.maxInputTokensPerRun) result.stats.incomplete = capMsg;
    else if (providers.length === 0)
      result.stats.incomplete = "no model API key is configured, so only deterministic checks ran. Add one free key (for example GEMINI_API_KEY) to the workflow.";

    // The review can take minutes. If the pull request was merged or closed in that
    // time, comments would arrive on finished work: post nothing.
    if ((await gh.getPull(pr.number)).state !== "open") {
      log("the pull request was merged or closed during the review; nothing is posted");
      return none("pull request was merged or closed during the review");
    }

    const threads = ownThreads(await gh.listThreads(pr.number), self);
    // Threads closed by reply on an earlier run count as resolved. Try the real
    // resolve again each time, so granting the permission later tidies them up.
    for (const t of threads) {
      if (t.isResolved || !isAddressed(t, self)) continue;
      t.isResolved = true;
      await gh.resolveThread(t.id).catch(() => {});
    }

    // Earlier findings: resolve the ones the new commits fixed.
    let resolved = 0;
    if (cfg.resolveOutdated && prev) {
      const open = threads.filter((t) => !t.isResolved);
      const changed = focus ?? new Set<string>();
      let rechecks = 0;
      for (const t of open) {
        const gone = !byPath.has(t.path);
        const touched = t.isOutdated || changed.has(t.path);
        if (!gone && !touched) continue;
        let fixed = gone;
        if (!gone && rechecks < 6 && router.maxInputTokens > 0) {
          rechecks++;
          try {
            fixed = await isFixed(router, repo, pr.headSha, t.body, t.path, t.line ?? t.originalLine ?? undefined);
          } catch (e) {
            if (!(e instanceof BudgetExceeded || e instanceof NoProviderAvailable)) throw e;
            break;
          }
        }
        if (!fixed) continue;
        try {
          await gh.resolveThread(t.id);
        } catch (e) {
          // The workflow token can only resolve threads with `contents: write`.
          // Without it, close the thread with a marked reply, once.
          log(`could not resolve thread (${(e as Error).message.slice(0, 80)}); replying instead`);
          await gh.replyToComment(pr.number, t.commentId, addressedReply(pr.headSha)).catch(() => {});
        }
        t.isResolved = true;
        resolved++;
      }
    }

    const fresh = withoutDuplicates(result.findings, threads, byPath);
    const toPost = fresh.slice(0, cfg.maxComments);
    const overflow = fresh.slice(cfg.maxComments);

    // Post everything as one review (one notification). If GitHub rejects the batch,
    // usually because one line is not in its version of the diff, place comments one by one.
    const comments = toPost.map((f) => formatComment(f, byPath));
    const unplaced: Finding[] = [];
    let posted = 0;
    let readOnly = false;
    const denied = (e: unknown): boolean => e instanceof GitHubError && (e.status === 403 || e.status === 401);
    if (comments.length > 0) {
      try {
        await gh.createReview(pr.number, pr.headSha, "", comments);
        posted = comments.length;
      } catch (e) {
        if (denied(e)) readOnly = true;
        else if (!(e instanceof GitHubError) || e.status !== 422) throw e;
        else {
          log(`batch review rejected (${e.message.slice(0, 120)}); posting individually`);
          for (const [i, c] of comments.entries()) {
            const single: ReviewComment = { path: c.path, line: c.line, side: "RIGHT", body: c.body.replace(/`{3,}suggestion\n[\s\S]*?\n`{3,}\n*/g, "") };
            try {
              await gh.createReviewComment(pr.number, pr.headSha, single);
              posted++;
            } catch {
              unplaced.push(toPost[i]!);
            }
          }
        }
      }
    }

    // The overview is written last so it never takes budget from finding or checking defects.
    let overview: string[] = [];
    if ((cfg.summary || cfg.diagram) && !result.stats.incomplete && (!focus || focus.size > 0)) {
      const w = await walkthrough({ files, title: pr.title, description: pr.body, config: cfg, router, log });
      if (w) overview = formatWalkthrough({ files: cfg.summary ? w.files : [], diagram: cfg.diagram ? w.diagram : undefined });
    }

    const partial = !!result.stats.incomplete;
    const state: RunState = {
      sha: pr.headSha,
      tokens: spent + router.usage.inputTokens + router.usage.outputTokens,
      runs: (prev?.runs ?? 0) + 1,
      ...((prev?.usd ?? 0) + router.costUsd > 0 ? { usd: Math.round(((prev?.usd ?? 0) + router.costUsd) * 1e6) / 1e6 } : {}),
      ...(partial ? { partial, ...(since ? { base: since } : {}) } : {}),
    };
    // The estimate must cover the whole change. A full review gives it alone; an
    // incremental review adds to the estimate stored by the earlier runs.
    const runRisk = focus && result.stats.parts === 0 ? 0 : result.stats.maxRisk;
    const earlierRisk = focus ? prev?.risk : 0;
    const risk = runRisk === undefined || earlierRisk === undefined ? undefined : Math.max(runRisk, earlierRisk);
    const keep = partial ? prev?.risk : risk;
    if (keep !== undefined) state.risk = Math.round(keep * 1000) / 1000;

    let approval: { approved: boolean; reason: string } | undefined;
    if (cfg.approve.mode === "safe" && !readOnly) {
      const d = approvalDecision({
        cfg: cfg.approve,
        allFiles,
        ignored,
        findings: fresh.length,
        candidates: result.stats.candidates,
        openThreads: threads.filter((t) => !t.isResolved).length,
        incomplete: result.stats.incomplete,
        filesSkipped: result.stats.filesSkipped.length,
        unverified: result.stats.unverified,
        triageSkipped: result.stats.triageSkipped,
        risk,
        draft: pr.draft,
      });
      approval = { approved: false, reason: d.reason };
      try {
        const mine = await gh.approvalsBy(pr.number, self);
        if (d.approve) {
          if (!mine.some((r) => r.commitId === pr.headSha)) await gh.approve(pr.number, pr.headSha, `Micronit approves \`${pr.headSha.slice(0, 7)}\`: ${d.reason}. This is an automatic check, not a human review.`);
          approval.approved = true;
        } else {
          // An approval of an earlier commit must not stay when this commit does not qualify.
          for (const r of mine) await gh.dismissReview(pr.number, r.id, `Micronit does not approve ${pr.headSha.slice(0, 7)}: ${d.reason}.`);
        }
      } catch (e) {
        if (!(e instanceof GitHubError)) throw e;
        approval = { approved: false, reason: d.approve ? "GitHub refused the approval. Check that the workflow has `pull-requests: write` and that the repository lets GitHub Actions approve pull requests" : d.reason };
        log(`approval step failed: ${e.message.slice(0, 160)}`);
      }
      log(`approval: ${approval.approved ? "approved" : "no"} (${approval.reason})`);
    }
    const body = formatSummary({
      state,
      posted,
      openEarlier: threads.filter((t) => !t.isResolved).length,
      resolved,
      unplaced,
      overflow,
      costUsd: router.costUsd,
      filesReviewed: result.stats.filesReviewed,
      filesSkipped: result.stats.filesSkipped,
      incomplete: result.stats.incomplete,
      usage: router.usage,
      providers: [...router.perProvider.keys()],
      incremental: !!prev,
      overview,
      approval,
    });
    if (!readOnly) {
      try {
        if (summary) await gh.updateIssueComment(summary.id, body);
        else await gh.createIssueComment(pr.number, body);
      } catch (e) {
        if (!denied(e)) throw e;
        readOnly = true;
      }
    }
    if (readOnly) {
      // Fork pull requests under `pull_request` get a read-only token. Findings
      // still reach the author as annotations on the changed lines.
      log("token cannot write to the pull request; reporting findings as annotations");
      o.emit?.(formatAnnotations(fresh), body.replace(/<!--[\s\S]*?-->/g, "").trim());
      return { status: "reviewed", readOnly: true, posted: 0, resolved, findings: fresh };
    }

    log(`done: ${posted} posted, ${resolved} resolved, ${result.stats.rejected} rejected by verification, ${result.stats.ungrounded} ungrounded`);
    return { status: "reviewed", posted, resolved, findings: fresh };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
