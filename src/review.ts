import type { Config } from "./config.ts";
import { ContextRetriever, renderSnippets } from "./context.ts";
import { addedLines, commentableLines, estimateTokens, renderFileDiff, splitFile } from "./diff.ts";
import type { Repo } from "./git.ts";
import { BudgetExceeded, NoProviderAvailable, extractJson, type Router } from "./llm.ts";
import { DETECT_SCHEMA, Fence, detectCap, VERIFY_SCHEMA, detectMessages, lookupResultMessage, recheckMessages, redactSecrets, safePath, verifyMessages } from "./prompts.ts";
import { runStaticAnalysis } from "./static.ts";
import { CATEGORIES, SEVERITIES, type Category, type DiffFile, type Finding, type Severity } from "./types.ts";

export interface ReviewInput {
  repo: Repo;
  headRef: string;
  /** Every reviewable file in the PR (ignore rules already applied). */
  files: DiffFile[];
  /** Incremental runs: look for new defects only in these paths. */
  focus?: Set<string>;
  title: string;
  description: string;
  config: Config;
  router: Router;
  /** Hints from external analyzers (SARIF). */
  extraHints?: Finding[];
  /** Benchmark ablation only: publish candidates without the verification stage. */
  skipVerify?: boolean;
  log?: (msg: string) => void;
}

export interface ReviewStats {
  filesReviewed: number;
  filesSkipped: string[];
  chunks: number;
  candidates: number;
  ungrounded: number;
  /** Findings confirmed by the decision model alone, because no generative model could be reached. */
  decisionOnly: number;
  /** Candidates that no model could check; they are not published. */
  unverified: number;
  /** Pieces the diff was divided into for detection, and how many got a usable answer. */
  parts: number;
  partsReviewed: number;
  /** Detection replies that were not usable JSON. */
  unusableReplies: number;
  /** Parts that got no generative request because the classifier scored them below decision.skip_below. */
  triageSkipped: number;
  /** Second detection requests made because the classifier was nearly sure and the first found nothing. */
  triageRetries: number;
  /** Candidates dropped by the decision-model pre-screen. */
  screened: number;
  /** Extra lookups the verifier asked for. */
  lookups: number;
  verified: number;
  rejected: number;
  staticDirect: number;
  staticHints: number;
  /** Highest classifier estimate of a defect over all parts. Undefined if any part got no estimate. */
  maxRisk?: number;
  /** Set when the run stopped early (budget or rate limits). */
  incomplete?: string;
}

export interface ReviewResult {
  findings: Finding[];
  /** Candidates the verifier turned down, for debugging and the benchmark. */
  rejected: { finding: Finding; verdict: string; confidence: number; reasoning: string; /** Decision-model probability that the claim is real, when one was asked. */ screen?: number }[];
  stats: ReviewStats;
}

const SYSTEM_OVERHEAD_TOKENS = 1_800;
const sevRank = (s: Severity): number => SEVERITIES.indexOf(s);

function norm(s: string): string {
  return s.replace(/\s+/g, "");
}

function filePriority(path: string): number {
  if (/\.(?:md|mdx|rst|txt)$/i.test(path)) return 3;
  if (/(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?|testdata)\/|[._-](?:test|spec)\.[a-z]+$|_test\.go$/i.test(path)) return 2;
  if (/\.(?:json|ya?ml|toml|ini|cfg|css|scss|html)$/i.test(path)) return 1;
  return 0;
}

/** Cuts a rendered file diff to a token allowance at a line boundary. */
function clip(text: string, maxTokens: number): { text: string; clipped: boolean } {
  if (estimateTokens(text) <= maxTokens) return { text, clipped: false };
  const maxChars = Math.floor(maxTokens * 3.6);
  const cut = text.lastIndexOf("\n", maxChars);
  return { text: `${text.slice(0, cut > 0 ? cut : maxChars)}\n[... rest of this file's diff omitted: too large ...]`, clipped: true };
}

interface RawCandidate {
  file?: unknown;
  start_line?: unknown;
  end_line?: unknown;
  severity?: unknown;
  category?: unknown;
  title?: unknown;
  explanation?: unknown;
  failure_scenario?: unknown;
  quote?: unknown;
  suggestion?: unknown;
}

/**
 * Turns one raw model candidate into a Finding, or undefined if it cannot be
 * trusted. The quoted line is the anchor of record: models miscount line
 * numbers far more often than they misquote, so when the quote is found in the
 * diff the finding is placed there, and when it is not found anywhere the
 * candidate is dropped as ungrounded.
 */
export function validateCandidate(raw: RawCandidate, byPath: Map<string, DiffFile>, cfg: Config): Finding | "ungrounded" | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  if (typeof raw.file !== "string" || typeof raw.title !== "string" || typeof raw.explanation !== "string") return undefined;
  const file = byPath.get(raw.file.trim().replace(/^[ab]\//, ""));
  if (!file) return undefined;
  if (!SEVERITIES.includes(raw.severity as Severity) || !(CATEGORIES as readonly string[]).includes(raw.category as string)) return undefined;
  const title = raw.title.trim();
  const explanation = raw.explanation.trim();
  if (title.length < 8 || explanation.length < 20) return undefined;

  let start = Number(raw.start_line);
  let end = Number(raw.end_line);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return undefined;
  if (end < start) [start, end] = [end, start];

  const commentable = commentableLines(file);
  const added = addedLines(file);

  const quote = typeof raw.quote === "string" ? norm(raw.quote.replace(/^\s*\d+\s*[+ ]\s/, "")) : "";
  let quoteLine: number | undefined;
  if (quote.length >= 6) {
    let bestDist = Infinity;
    for (const h of file.hunks)
      for (const l of h.lines) {
        if (l.newLine === undefined) continue;
        const text = norm(l.text);
        if (text.length < 4 || !(text.includes(quote) || (text.length >= 12 && quote.includes(text)))) continue;
        // Prefer an added line, then the one closest to where the model pointed.
        const dist = Math.abs(l.newLine - end) + (l.kind === "add" ? 0 : 1000);
        if (dist < bestDist) {
          bestDist = dist;
          quoteLine = l.newLine;
        }
      }
    if (quoteLine === undefined) return "ungrounded";
  }

  if (quoteLine !== undefined && (quoteLine < start || quoteLine > end)) {
    // The numbers and the quote disagree; trust the quote.
    start = end = quoteLine;
  }
  if (end - start > 30) start = end = quoteLine ?? end;
  if (!commentable.has(end)) {
    // Snap to the nearest line GitHub will accept, within a few lines.
    let best: number | undefined;
    for (const n of commentable) if (Math.abs(n - end) <= 3 && (best === undefined || Math.abs(n - end) < Math.abs(best - end))) best = n;
    if (best === undefined) return quote ? undefined : "ungrounded";
    start = end = best;
  }
  if (!commentable.has(start)) start = end;
  // A multi-line comment must sit inside one hunk.
  const hunk = file.hunks.find((h) => h.lines.some((l) => l.newLine === end));
  if (!hunk?.lines.some((l) => l.newLine === start)) start = end;
  // The reviewer comments on the change: the range must touch or sit next to an added line.
  let nearAdded = false;
  for (let n = start - 3; n <= end + 3; n++) if (added.has(n)) nearAdded = true;
  if (!nearAdded && file.additions > 0) return undefined;

  const scenario = typeof raw.failure_scenario === "string" ? raw.failure_scenario.trim() : "";
  let suggestion: string | undefined;
  if (cfg.suggestions && typeof raw.suggestion === "string" && raw.suggestion.trim() && raw.suggestion.split("\n").length <= 30) {
    let allAdded = true;
    for (let n = start; n <= end; n++) if (!added.has(n)) allAdded = false;
    if (allAdded) suggestion = raw.suggestion.replace(/^```\w*\n|\n```\s*$/g, "");
  }

  return {
    file: file.path,
    startLine: start,
    line: end,
    severity: raw.severity as Severity,
    category: raw.category as Category,
    title: title.slice(0, 160),
    body: [explanation.slice(0, 900), scenario ? `**Failure scenario:** ${scenario.slice(0, 600)}` : ""].filter(Boolean).join("\n\n"),
    suggestion,
    confidence: 0,
    source: "llm",
  };
}

function overlaps(a: Finding, b: Finding): boolean {
  return a.file === b.file && a.startLine <= b.line + 2 && b.startLine <= a.line + 2;
}

/** Keeps the most severe of any findings that sit on the same lines. */
export function dedupe(findings: Finding[]): Finding[] {
  const sorted = [...findings].sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || b.confidence - a.confidence);
  const out: Finding[] = [];
  for (const f of sorted) if (!out.some((o) => overlaps(o, f) && (o.category === f.category || o.line === f.line))) out.push(f);
  return out;
}

const titleWords = (t: string): Set<string> => new Set(t.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);

/**
 * One comment for one problem. When the same mistake is made at several places
 * in a file (measured: six comments for one unawaited-forEach pattern), the
 * best finding stays and names the other lines.
 */
export function collapseRepeats(findings: Finding[]): Finding[] {
  const out: (Finding & { also?: number[] })[] = [];
  for (const f of [...findings].sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || b.confidence - a.confidence)) {
    const words = titleWords(f.title);
    const twin = f.source === "llm" ? out.find((o) => {
      if (o.source !== "llm" || o.file !== f.file || o.category !== f.category) return false;
      const other = titleWords(o.title);
      const shared = [...words].filter((w) => other.has(w)).length;
      return shared / Math.max(1, Math.min(words.size, other.size)) >= 0.6;
    }) : undefined;
    if (twin) (twin.also ??= []).push(f.line);
    else out.push({ ...f });
  }
  return out.map(({ also, ...f }) => (also?.length ? { ...f, body: `${f.body}\n\nThe same problem is also at line${also.length > 1 ? "s" : ""} ${[...new Set(also)].sort((a, b) => a - b).join(", ")}.` } : f));
}

interface Verdict {
  verdict: "confirmed" | "rejected" | "uncertain";
  confidence: number;
  reasoning: string;
  evidence: string;
}

/** Input tokens a run may spend on classifier estimates. The free tier has a per-minute token limit. */
const TRIAGE_TOKEN_ALLOWANCE = 30_000;
const TRIAGE_LABELS = {
  security: "security (injection, missing or bypassable authorization, trust in client data)",
  logic: "behaviour (wrong condition or operator, off-by-one, missing null or empty case, lost error)",
  concurrency: "concurrency (race, lost update, missing lock or transaction, operation not awaited)",
  regression: "regression (behaviour that callers depend on is broken, or a safeguard was removed)",
};
/** The focused detection pass (index into DETECT_LENSES) for each family. */
const TRIAGE_LENS = { security: 2, logic: 1, concurrency: 2, regression: 1 };

/** A short piece of a model reply for the log, with secrets hidden and no line breaks. */
function sanitizeForLog(text: string): string {
  return redactSecrets(text).replace(/\s+/g, " ").slice(0, 200);
}

/** Yes/no questions about a diff, one for each family of defect. */
export const TRIAGE_QUESTIONS = {
  security: "Does this change add code with a security defect, such as injection, path traversal, a missing or bypassable authorization check, or trust in data that the client controls? Answer no if the added code is safe.",
  logic: "Does this change add code with a behaviour defect, such as a wrong condition or operator, an off-by-one error, a missing null or empty case that realistic input reaches, or an error that is lost? Answer no if the added code behaves correctly.",
  concurrency: "Does this change add or expose a race condition, a lost update, a missing lock or transaction, or an operation that is not awaited? Answer no if the added code is safe under concurrent use.",
  regression: "Does this change break behaviour that existing callers depend on, or remove a safeguard that the earlier code had? Answer no if existing behaviour is preserved.",
};

export const SCREEN_QUESTION =
  "Is the claim a real defect that this change introduces or exposes, that is present in the code shown, and that a maintainer would want corrected before merge? Answer no if the code shown already prevents it, if the claim misreads the code, or if it is a matter of style or preference.";

/** Evidence given to the decision model for one candidate. */
export function screenInput(f: Finding, fileDiff: string, code: string, context: string): string {
  return `Claim by a code reviewer about a pull request:\nFile: ${safePath(f.file)} lines ${f.startLine}-${f.line}\n${f.title}\n${f.body}\n\nDiff of the file:\n${clip(fileDiff, 6_000).text}\n\nCurrent code around the claim:\n${clip(code, 6_000).text}${context ? `\n\nRelated definitions:\n${clip(context, 3_000).text}` : ""}`;
}

type Lookup = { tool: "search"; query: string } | { tool: "read"; path: string; line: number };

/** Lookup requests in a verifier reply; anything malformed is dropped. */
export function parseLookups(text: string): Lookup[] {
  const j = extractJson(text) as { need?: unknown; verdict?: unknown } | undefined;
  if (!j || typeof j !== "object" || j.verdict !== undefined || !Array.isArray(j.need)) return [];
  const out: Lookup[] = [];
  for (const raw of j.need.slice(0, 3) as { tool?: unknown; query?: unknown; path?: unknown; line?: unknown }[]) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.tool === "search" && typeof raw.query === "string" && raw.query.trim()) out.push({ tool: "search", query: raw.query.slice(0, 120) });
    else if (raw.tool === "read" && typeof raw.path === "string" && raw.path.trim()) out.push({ tool: "read", path: raw.path.slice(0, 300), line: Number(raw.line) || 1 });
  }
  return out;
}

export function parseVerdict(text: string): Verdict | undefined {
  const j = extractJson(text) as Partial<Verdict> | undefined;
  if (!j || typeof j !== "object") return undefined;
  if (j.verdict !== "confirmed" && j.verdict !== "rejected" && j.verdict !== "uncertain") return undefined;
  let confidence = Number(j.confidence);
  if (!Number.isFinite(confidence)) return undefined;
  // Some models answer on a 0-10 or 0-100 scale despite the instruction.
  if (confidence > 1 && confidence <= 10) confidence /= 10;
  else if (confidence > 10 && confidence <= 100) confidence /= 100;
  return {
    verdict: j.verdict,
    confidence: Math.min(1, Math.max(0, confidence)),
    reasoning: typeof j.reasoning === "string" ? j.reasoning.slice(0, 1200) : "",
    evidence: typeof j.evidence === "string" ? j.evidence : "",
  };
}

async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

const IDENT_RE = /`([A-Za-z_$][\w$.]{2,})\(?\)?`|\b([A-Za-z_$][\w$]*[A-Z_][\w$]*|[a-z]+_[a-z_]+)\b/g;

function identifiersIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(IDENT_RE)) {
    const name = (m[1] ?? m[2] ?? "").split(".").pop()!;
    if (name.length >= 3) out.add(name);
  }
  return [...out].slice(0, 12);
}

export async function review(input: ReviewInput): Promise<ReviewResult> {
  const { config: cfg, router } = input;
  const log = input.log ?? (() => {});
  const fence = new Fence();
  const retriever = new ContextRetriever(input.repo, input.headRef);
  const byPath = new Map(input.files.map((f) => [f.path, f]));
  const stats: ReviewStats = { filesReviewed: 0, filesSkipped: [], chunks: 0, candidates: 0, ungrounded: 0, parts: 0, partsReviewed: 0, unusableReplies: 0, triageSkipped: 0, triageRetries: 0, decisionOnly: 0, unverified: 0, screened: 0, lookups: 0, verified: 0, rejected: 0, staticDirect: 0, staticHints: 0 };

  // A change that only removes lines is reviewed too: the removed line can be a safeguard.
  let targets = input.files.filter((f) => !f.binary && f.status !== "deleted" && f.additions + f.deletions > 0);
  if (input.focus) targets = targets.filter((f) => input.focus!.has(f.path));
  targets.sort((a, b) => filePriority(a.path) - filePriority(b.path) || b.additions - a.additions);
  if (targets.length > cfg.limits.maxFiles) {
    stats.filesSkipped.push(...targets.slice(cfg.limits.maxFiles).map((f) => f.path));
    targets = targets.slice(0, cfg.limits.maxFiles);
  }

  // Stage 0: deterministic checks. These do not depend on any model.
  const stat = cfg.static.enabled ? runStaticAnalysis(targets, cfg.static.disableRules) : { direct: [], hints: [] };
  const hints = [...stat.hints, ...(input.extraHints ?? []).filter((h) => byPath.has(h.file))];
  stats.staticDirect = stat.direct.length;
  stats.staticHints = hints.length;

  const stop = (e: unknown): boolean => {
    if (e instanceof BudgetExceeded || e instanceof NoProviderAvailable) {
      stats.incomplete ??= e.message;
      return true;
    }
    return false;
  };

  // Stage 1: candidate detection, in chunks sized to the largest provider window.
  const window = router.maxInputTokens;
  const candidates: Finding[] = [];
  if (window > 0 && targets.length > 0) {
    // A model that gets a whole large pull request in one request reports very few
    // defects (measured: 18 candidates for 50 pull requests). Smaller requests find more.
    const chunkBudget = Math.max(1_500, Math.min(window, cfg.detectChunkTokens) - SYSTEM_OVERHEAD_TOKENS - estimateTokens(cfg.instructions) - 900);
    interface Part {
      id: number;
      file: DiffFile;
      diff: string;
      context: string;
      tokens: number;
    }
    const parts: Part[] = [];
    for (const file of targets) {
      // A file whose diff is larger than one request is divided, never cut off.
      const pieces = splitFile(file, Math.floor(chunkBudget * 0.6));
      for (const [n, piece] of pieces.entries()) {
        const diff = redactSecrets(renderFileDiff(piece));
        const diffTokens = estimateTokens(diff);
        let context = "";
        if (cfg.context.enabled) {
          const allowance = Math.min(cfg.context.maxTokens, Math.floor(chunkBudget * 0.45), Math.max(500, diffTokens * 2), chunkBudget - diffTokens - 100);
          try {
            if (allowance > 200) context = redactSecrets(renderSnippets(await retriever.forFile(piece, input.files, allowance)));
          } catch (e) {
            // Context is an aid; a retrieval failure must not stop the review.
            log(`context retrieval failed for ${file.path}: ${(e as Error).message}`);
          }
        }
        const label = `${file.status === "added" ? " (new file)" : ""}${pieces.length > 1 ? ` (part ${n + 1} of ${pieces.length})` : ""}`;
        parts.push({ id: parts.length, file, diff: `### File: ${safePath(file.path)}${label}\n${diff}`, context, tokens: diffTokens + estimateTokens(context) + 30 });
      }
    }
    stats.parts = parts.length;

    const chunks: Part[][] = [];
    let cur: Part[] = [];
    let curTokens = 0;
    for (const p of parts) {
      if (cur.length > 0 && curTokens + p.tokens > chunkBudget) {
        chunks.push(cur);
        cur = [];
        curTokens = 0;
      }
      cur.push(p);
      curTokens += p.tokens;
    }
    if (cur.length) chunks.push(cur);
    stats.chunks = chunks.length;

    const jobs = chunks.flatMap((chunk, idx) => Array.from({ length: cfg.detectPasses }, (_, lens) => ({ chunk, idx, lens })));
    const reviewed = new Set<number>();
    let triageTokens = 0;
    const risks: number[] = [];
    let riskMissing = false;
    const differentModels = cfg.detectPassModels === "different" && cfg.detectPasses > 1;
    // Later passes of a chunk wait here for the model that answered its first pass.
    const firstModel = chunks.map(() => {
      let resolve!: (model: string | undefined) => void;
      const promise = new Promise<string | undefined>((r) => (resolve = r));
      return { promise, resolve };
    });
    const runPass = async ({ chunk, idx, lens }: (typeof jobs)[number]): Promise<void> => {
      if (stats.incomplete) return;
      const paths = new Set(chunk.map((p) => p.file.path));
      // The decision model reads the diff first. Its estimate tells the detector what to
      // look for, and decides if an empty answer deserves a second, focused request.
      const diffText = chunk.map((p) => p.diff).join("\n\n");
      let triage: Record<keyof typeof TRIAGE_QUESTIONS, number> | undefined;
      const skipMode = cfg.decision.skipBelow > 0;
      // An approval also depends on the estimate, so it gets the same wait.
      const needEstimate = skipMode || cfg.approve.mode === "safe";
      if (lens === 0 && cfg.decision.triage && (needEstimate || triageTokens + estimateTokens(diffText) <= TRIAGE_TOKEN_ALLOWANCE)) {
        triageTokens += estimateTokens(diffText);
        const ask = () => router.decideAll(`Diff of a pull request. Numbered lines are the new file; "+" marks added lines, "-" removed lines.\n\n${diffText}`, TRIAGE_QUESTIONS);
        triage = await ask();
        // When the estimate decides if the detector runs at all, it is worth a wait for the per-minute limit.
        for (let i = 0; needEstimate && !triage && router.hasDecisionModel && i < 5; i++) {
          await new Promise((r) => setTimeout(r, 13_000));
          triage = await ask();
        }
      }
      if (lens === 0) {
        if (triage) risks.push(Math.max(...Object.values(triage)));
        else riskMissing = true;
      }
      if (skipMode && triage && Math.max(...Object.values(triage)) < cfg.decision.skipBelow) {
        // The classifier is nearly sure that this part has no defect: no generative request is made for it.
        stats.triageSkipped++;
        for (const p of chunk) reviewed.add(p.id);
        log(`chunk ${idx + 1}/${chunks.length}: skipped, classifier maximum ${Math.max(...Object.values(triage)).toFixed(2)}`);
        return;
      }
      const ranked = triage ? (Object.entries(triage) as [keyof typeof TRIAGE_QUESTIONS, number][]).sort((a, b) => b[1] - a[1]) : [];
      const detect = (lensIndex: number) => detectMessages({
        fence,
        instructions: cfg.instructions,
        title: input.title,
        description: redactSecrets(input.description),
        diff: chunk.map((p) => p.diff).join("\n\n"),
        // A pass that sees only the diff is not anchored by the retrieved code, and can find other defects.
        context: cfg.detectPassContext === "mixed" && lens === 1 ? "" : chunk.map((p) => p.context).filter(Boolean).join("\n\n"),
        hints: hints.filter((h) => paths.has(h.file)),
        otherFiles: input.files.filter((f) => !paths.has(f.path)).map((f) => safePath(f.path)),
        lens: lensIndex,
        mode: cfg.detectMode,
        likely: ranked.filter(([, p]) => p >= 0.6).map(([k]) => TRIAGE_LABELS[k]),
      });
      try {
        const avoid = differentModels && lens > 0 ? await firstModel[idx]!.promise : undefined;
        let found = 0;
        for (const lensIndex of [lens, -1]) {
          // Second request: only when the first found nothing and the classifier is nearly sure.
          if (lensIndex === -1 && (found > 0 || !ranked[0] || ranked[0][1] < cfg.decision.accept)) break;
          const messages = detect(lensIndex === -1 ? TRIAGE_LENS[ranked[0]![0]] : lensIndex);
        // Only {"findings":[...]} is an answer. An empty reply, {}, null or prose is a failed
        // request, never "no defects": it is asked again once, and then the part stays unreviewed.
        let res = await router.chat({ messages, schema: DETECT_SCHEMA, stage: "detect", ...(avoid ? { avoid } : {}) });
        let parsed = extractJson(res.text) as { findings?: unknown } | undefined;
        if (!Array.isArray(parsed?.findings)) {
          stats.unusableReplies++;
          log(`chunk ${idx + 1}: reply from ${res.provider} did not match the schema, asking again: ${JSON.stringify(sanitizeForLog(res.text))}`);
          res = await router.chat({ messages, schema: DETECT_SCHEMA, stage: "detect", avoid: res.model });
          parsed = extractJson(res.text) as { findings?: unknown } | undefined;
          if (!Array.isArray(parsed?.findings)) {
            stats.unusableReplies++;
            log(`chunk ${idx + 1}: second reply from ${res.provider} did not match the schema: ${JSON.stringify(sanitizeForLog(res.text))}`);
            continue;
          }
        }
        if (lens === 0) firstModel[idx]!.resolve(res.model);
        const list = parsed.findings.slice(0, detectCap(cfg.detectMode));
        for (const raw of list) {
          const f = validateCandidate(raw as RawCandidate, byPath, cfg);
          // A candidate for a file outside this chunk was not derived from its diff.
          if (f === "ungrounded") stats.ungrounded++;
          else if (f && paths.has(f.file)) {
            // Remembered so that a different model checks the finding, when one is available.
            f.detectedBy = res.model;
            candidates.push(f);
            found++;
          }
        }
        if (lensIndex === -1) stats.triageRetries++;
        for (const p of chunk) reviewed.add(p.id);
        log(`chunk ${idx + 1}/${chunks.length} pass ${lensIndex === -1 ? "focused" : lens + 1} (${res.provider}): ${list.length} raw candidates${ranked[0] ? `, classifier ${ranked[0][0]} ${ranked[0][1].toFixed(2)}` : ""}`);
        }
      } catch (e) {
        if (!stop(e)) throw e;
      }
    };
    await pool(jobs, 3, async (job) => {
      try {
        await runPass(job);
      } finally {
        // A first pass that ended without an answer must not leave the later passes waiting.
        if (job.lens === 0) firstModel[job.idx]!.resolve(undefined);
      }
    });
    stats.partsReviewed = reviewed.size;
    if (!riskMissing && risks.length === chunks.length) stats.maxRisk = Math.max(0, ...risks);
    const missed = new Set(parts.filter((p) => !reviewed.has(p.id)).map((p) => p.file.path));
    stats.filesReviewed = new Set(parts.map((p) => p.file.path)).size - missed.size;
    stats.filesSkipped.push(...missed);
    if (missed.size > 0) stats.incomplete ??= `${parts.length - reviewed.size} of ${parts.length} parts of the diff got no usable answer from a model`;
  } else if (targets.length > 0) {
    stats.incomplete = "no LLM provider is configured; only deterministic checks ran";
  }

  // High-severity static hints get a verification pass even if the detector did not pick them up.
  const strongHints = hints.filter((h) => sevRank(h.severity) <= sevRank("high") && !candidates.some((c) => overlaps(c, h))).slice(0, 4);
  let pending = dedupe([...candidates, ...strongHints]).filter(
    (f) => cfg.categories.includes(f.category) && sevRank(f.severity) <= sevRank(cfg.minSeverity),
  );
  // Anything a direct static rule already reports does not need a second comment.
  pending = pending.filter((f) => !stat.direct.some((d) => d.file === f.file && Math.abs(d.line - f.line) <= 1));
  stats.candidates = pending.length;
  pending = pending.slice(0, cfg.limits.maxCandidates);

  // Stage 2: each candidate is checked on its own against the current code.
  const confirmed: Finding[] = [];
  const rejected: ReviewResult["rejected"] = [];
  if (input.skipVerify) confirmed.push(...pending.map((f) => ({ ...f, confidence: 1 })));
  const decisionOnly = (f: Finding, screen: number | undefined): void => {
    if (screen !== undefined && screen >= cfg.decision.accept) {
      confirmed.push({ ...f, confidence: screen, screen });
      stats.verified++;
      stats.decisionOnly++;
    } else stats.unverified++;
  };
  // Set when the generative models stop answering (budget, quota). From then on
  // the decision model alone decides, with a stricter bar.
  let generativeDown: string | undefined;
  await pool(input.skipVerify ? [] : pending, 2, async (f) => {
    const file = byPath.get(f.file)!;
    const budget = Math.max(1_500, (router.maxInputTokens || 8_000) - SYSTEM_OVERHEAD_TOKENS - 600);
    const win = await retriever.window(f.file, f.line, 60, 40);
    if (!win) return;
    const fileDiff = clip(redactSecrets(renderFileDiff(file)), Math.floor(budget * 0.4)).text;
    const code = clip(redactSecrets(win.text), Math.floor(budget * 0.35)).text;
    let context = "";
    if (cfg.context.enabled) {
      const names = identifiersIn(`${f.title}\n${f.body}`);
      const snips = await retriever.lookup(names, f.file, Math.floor(budget * 0.2), input.files).catch(() => []);
      context = redactSecrets(renderSnippets(snips.filter((s) => !(s.path === f.file && s.startLine >= win.start && s.endLine <= win.end))));
    }
    // Cheap first check. The decision model reads the same evidence and returns a
    // probability; candidates it is nearly sure are wrong skip the generative check.
    const screen = await router.decide(screenInput(f, fileDiff, code, context), SCREEN_QUESTION);
    try {
      if (screen !== undefined && screen < cfg.decision.gate) {
        rejected.push({ finding: f, verdict: "screened", confidence: screen, reasoning: "decision model pre-screen", screen });
        stats.rejected++;
        stats.screened++;
        return;
      }
      if (generativeDown || router.maxInputTokens === 0) {
        decisionOnly(f, screen);
        return;
      }
      // The verifier may follow the code across files before it decides: each round
      // it can ask for definitions, uses or file regions, which are read from the
      // commit and returned as data. The rounds are bounded, and the last one must answer.
      const messages = verifyMessages({ fence, instructions: cfg.instructions, finding: f, fileDiff, window: code, context, lookups: cfg.maxLookupRounds });
      let v: Verdict | undefined;
      for (let round = 0; ; round++) {
        const res = await router.chat({ messages, schema: VERIFY_SCHEMA, stage: "verify", maxOutputTokens: 2_500, avoid: f.detectedBy });
        const need = round < cfg.maxLookupRounds ? parseLookups(res.text) : [];
        if (need.length === 0) {
          v = parseVerdict(res.text);
          break;
        }
        const share = Math.floor((budget * 0.25) / need.length);
        const results: string[] = [];
        for (const n of need) results.push(n.tool === "search" ? await retriever.search(n.query, input.files, share) : await retriever.read(n.path, n.line, share));
        stats.lookups += need.length;
        messages.push({ role: "assistant", content: res.text.slice(0, 2_000) }, lookupResultMessage(fence, redactSecrets(results.join("\n\n")), cfg.maxLookupRounds - round - 1));
      }
      if (!v) {
        // No usable verdict. A very sure decision model is enough to keep the finding.
        if (screen !== undefined && screen >= cfg.decision.accept) {
          confirmed.push({ ...f, confidence: screen, screen });
          stats.verified++;
          stats.decisionOnly++;
        } else {
          rejected.push({ finding: f, verdict: "unparseable", confidence: 0, reasoning: "", screen });
          stats.rejected++;
        }
        return;
      }
      let { verdict, confidence } = v;
      if (verdict === "confirmed") {
        // Grounding: the evidence must be a real line of the file near the finding.
        const ev = norm(v.evidence.replace(/^\s*\d+\s{1,3}/, ""));
        const hay = win.text.split("\n").map((l) => norm(l.replace(/^\s*\d+\s{3}/, "")));
        if (ev.length < 6 || !hay.some((l) => l.length >= 4 && (l.includes(ev) || ev.includes(l) && l.length >= 12))) {
          verdict = "uncertain";
          confidence = Math.min(confidence, 0.4);
        }
      }
      if (verdict === "confirmed" && confidence >= cfg.minConfidence) {
        confirmed.push({ ...f, confidence, screen });
        stats.verified++;
      } else {
        rejected.push({ finding: f, verdict, confidence, reasoning: v.reasoning, screen });
        stats.rejected++;
      }
    } catch (e) {
      if (!(e instanceof BudgetExceeded || e instanceof NoProviderAvailable)) throw e;
      generativeDown ??= e.message;
      decisionOnly(f, screen);
    }
  });
  if (generativeDown ?? (pending.length > 0 && router.maxInputTokens === 0 ? "no generative model is available" : undefined)) {
    stats.incomplete ??= `${generativeDown ?? "no generative model is available"}; ${stats.decisionOnly} finding(s) were checked by the decision model alone and ${stats.unverified} candidate(s) could not be checked`;
  }

  const findings = collapseRepeats(
    dedupe([...stat.direct, ...confirmed]).filter((f) => cfg.categories.includes(f.category) && sevRank(f.severity) <= sevRank(cfg.minSeverity)),
  ).sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || b.confidence - a.confidence || a.file.localeCompare(b.file) || a.line - b.line);

  return { findings, rejected, stats };
}

/** True if an earlier finding is no longer present in the current code at `path`. */
export async function isFixed(
  router: Router,
  repo: Repo,
  headRef: string,
  claim: string,
  path: string,
  line: number | undefined,
): Promise<boolean> {
  const retriever = new ContextRetriever(repo, headRef);
  const win = await retriever.window(path, line ?? 1, line ? 50 : 0, line ? 50 : 200);
  // The file is gone, so the code the comment was about is gone.
  if (!win) return true;
  // A yes/no question: ask the decision model first. It costs no output tokens.
  const p = await router.decide(
    `Finding reported by an earlier review:\n${redactSecrets(claim).slice(0, 2000)}\n\nCurrent code of ${safePath(path)}:\n${clip(redactSecrets(win.text), 8_000).text}`,
    "Is the defect that the finding describes still present in the current code shown? Answer no if the code was corrected or removed.",
  );
  if (p !== undefined) return p <= 0.2;
  const fence = new Fence();
  const budget = Math.max(1_000, router.maxInputTokens - 1_200);
  const res = await router.chat({
    messages: recheckMessages({ fence, claim: redactSecrets(claim), path, window: clip(redactSecrets(win.text), Math.floor(budget * 0.7)).text }),
    schema: VERIFY_SCHEMA,
    stage: "decide",
    maxOutputTokens: 1_500,
  });
  const v = parseVerdict(res.text);
  return v?.verdict === "rejected" && v.confidence >= 0.7;
}
