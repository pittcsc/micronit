import { createHash } from "node:crypto";
import type { ReviewComment, ReviewThread } from "./github.ts";
import type { DiffFile, Finding, Usage } from "./types.ts";

/**
 * Comment formatting and cross-run state.
 *
 * There is no server, so state lives in the pull request itself: each inline
 * comment carries a hidden fingerprint, and the single summary comment carries
 * the last reviewed commit and the tokens spent so far. Markers are only read
 * from comments written by the reviewer's own account; anyone can type an HTML
 * comment, so a marker by another author means nothing.
 */

const FINDING_MARK = /<!-- micronit:f v1 ([0-9a-f]{16}) -->/;
const SUMMARY_MARK = /<!-- micronit:summary v1 ([A-Za-z0-9+/=]+) -->/;

export interface RunState {
  sha: string;
  /** Input plus output tokens spent on this PR across all runs. */
  tokens: number;
  runs: number;
  /** US dollars spent on paid models for this pull request, across all runs. */
  usd?: number;
  /** The run at `sha` did not finish. That commit can be reviewed again. */
  partial?: boolean;
  /** The last commit that a run reviewed in full. Later runs review what changed since it. */
  base?: string;
  /** Highest classifier estimate of a defect over all complete runs. Absent if a run had no estimate. */
  risk?: number;
}

/**
 * Identity of a finding that survives line shifts and rewording: the file, the
 * category and the text of the anchored line. The title is left out because the
 * model phrases the same defect differently on every run.
 */
export function fingerprint(f: Finding, files: Map<string, DiffFile>): string {
  let anchor = "";
  const file = files.get(f.file);
  if (file) for (const h of file.hunks) for (const l of h.lines) if (l.newLine === f.line) anchor = l.text;
  return createHash("sha256")
    .update(`${f.file}\0${f.rule ?? f.category}\0${anchor.replace(/\s+/g, "")}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Makes model-written text safe to post. The model may have been steered by
 * text in the PR, so its output must not be able to ping people, load remote
 * images (which leak the viewer's IP and can smuggle data out in the URL),
 * present links with misleading labels, or inject raw HTML or our own markers.
 */
export function sanitize(text: string, maxLen: number): string {
  let out = text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\bhttps?:\/\/\S+/g, (u) => `\`${u.replace(/`/g, "")}\``)
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, "$1@​")
    .replace(/(^|\s)#(?=\d)/g, "$1#​");
  if (out.length > maxLen) out = `${out.slice(0, maxLen).trimEnd()}…`;
  return out.trim();
}

const SEVERITY_LABEL: Record<Finding["severity"], string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };

export function formatComment(f: Finding, files: Map<string, DiffFile>): ReviewComment {
  const parts = [`**${SEVERITY_LABEL[f.severity]} · ${f.category}** — ${sanitize(f.title, 200)}`, sanitize(f.body, 1800)];
  if (f.suggestion !== undefined) {
    // A longer fence than anything inside keeps the suggestion from closing its own block.
    const longest = Math.max(2, ...[...f.suggestion.matchAll(/`+/g)].map((m) => m[0].length));
    const fence = "`".repeat(longest + 1);
    parts.push(`${fence}suggestion\n${f.suggestion.replace(/<!--/g, "<​!--")}\n${fence}`);
  }
  if (f.source === "static") parts.push(`<sub>Deterministic check \`${f.rule}\`</sub>`);
  parts.push(`<!-- micronit:f v1 ${fingerprint(f, files)} -->`);
  const c: ReviewComment = { path: f.file, line: f.line, side: "RIGHT", body: parts.join("\n\n") };
  if (f.startLine < f.line) {
    c.start_line = f.startLine;
    c.start_side = "RIGHT";
  }
  return c;
}

const ADDRESSED_MARK = "<!-- micronit:addressed v1 -->";

export function addressedReply(sha: string): string {
  return `Addressed as of \`${sha.slice(0, 7)}\`.\n\n${ADDRESSED_MARK}`;
}

/** True when this reviewer already closed the thread by reply (it lacked permission to resolve it). */
export function isAddressed(t: ReviewThread, self: string): boolean {
  return t.lastAuthor === self && t.lastBody.includes(ADDRESSED_MARK);
}

export function findingMark(body: string): string | undefined {
  return FINDING_MARK.exec(body)?.[1];
}

/** Threads this reviewer opened earlier. */
export function ownThreads(threads: ReviewThread[], self: string): ReviewThread[] {
  return threads.filter((t) => t.author === self && FINDING_MARK.test(t.body));
}

/** Drops findings that an earlier run already raised, whether or not that thread is still open. */
export function withoutDuplicates(findings: Finding[], own: ReviewThread[], files: Map<string, DiffFile>): Finding[] {
  const marks = new Set(own.map((t) => findingMark(t.body)));
  return findings.filter((f) => {
    if (marks.has(fingerprint(f, files))) return false;
    // Same place, different wording: an open thread already covers these lines.
    return !own.some((t) => t.path === f.file && t.line !== null && !t.isResolved && Math.abs(t.line - f.line) <= 2);
  });
}

export function readState(body: string): RunState | undefined {
  const m = SUMMARY_MARK.exec(body);
  if (!m) return undefined;
  try {
    const s = JSON.parse(Buffer.from(m[1]!, "base64").toString("utf8")) as Partial<RunState>;
    if (typeof s.sha !== "string" || !/^[0-9a-f]{40}$/.test(s.sha)) return undefined;
    const base = typeof s.base === "string" && /^[0-9a-f]{40}$/.test(s.base) ? s.base : undefined;
    // State written before `partial` existed marks a full review.
    const usd = Number(s.usd) > 0 ? { usd: Number(s.usd) } : {};
    const risk = typeof s.risk === "number" && s.risk >= 0 && s.risk <= 1 ? { risk: s.risk } : {};
    return { sha: s.sha, tokens: Number(s.tokens) || 0, runs: Number(s.runs) || 0, ...usd, ...risk, ...(s.partial === true ? { partial: true, ...(base ? { base } : {}) } : { base: s.sha }) };
  } catch {
    return undefined;
  }
}

export interface SummaryInput {
  state: RunState;
  posted: number;
  openEarlier: number;
  resolved: number;
  /** Findings that could not be placed inline. */
  unplaced: Finding[];
  /** Verified findings beyond the comment cap. */
  overflow: Finding[];
  /** US dollars this run spent on paid models. */
  costUsd?: number;
  filesReviewed: number;
  filesSkipped: string[];
  incomplete?: string;
  usage: Usage;
  providers: string[];
  incremental: boolean;
  /** Pre-rendered overview sections (change table, sequence diagram). */
  overview?: string[];
  /** Result of the automatic approval rule, when approve.mode is on. */
  approval?: { approved: boolean; reason: string };
}

export function formatSummary(i: SummaryInput): string {
  const lines: string[] = ["### Micronit review"];
  const sha = i.state.sha.slice(0, 7);
  if (i.posted === 0 && i.unplaced.length === 0) {
    lines.push(i.openEarlier > 0 ? `No new findings at \`${sha}\`. ${i.openEarlier} earlier finding${i.openEarlier === 1 ? " is" : "s are"} still open.` : `No findings at \`${sha}\`.`);
  } else {
    const n = i.posted + i.unplaced.length;
    lines.push(`${n} ${i.incremental ? "new " : ""}finding${n === 1 ? "" : "s"} at \`${sha}\`${i.openEarlier ? `; ${i.openEarlier} earlier still open` : ""}.`);
  }
  if (i.resolved > 0) lines.push(`Resolved ${i.resolved} earlier thread${i.resolved === 1 ? "" : "s"} that the new commits addressed.`);
  const listed = [...i.unplaced, ...i.overflow];
  if (listed.length) {
    lines.push("", i.unplaced.length ? "Not shown inline:" : "Further findings (over the inline comment limit):");
    for (const f of listed.slice(0, 15)) lines.push(`- \`${f.file.replace(/`/g, "")}:${f.line}\` **${SEVERITY_LABEL[f.severity]} · ${f.category}** — ${sanitize(f.title, 200)}`);
  }
  if (i.incomplete) lines.push("", `> Review is partial: ${sanitize(i.incomplete, 300)}`);
  if (i.filesSkipped.length) lines.push("", `Not reviewed (${i.filesSkipped.length}): ${i.filesSkipped.slice(0, 8).map((p) => `\`${p.replace(/`/g, "")}\``).join(", ")}${i.filesSkipped.length > 8 ? ", …" : ""}`);
  if (i.approval) lines.push("", i.approval.approved ? `**Approved automatically:** ${i.approval.reason}.` : `Not approved automatically: ${i.approval.reason}.`);
  if (i.overview?.length) lines.push(...i.overview);
  const tokens = i.usage.inputTokens + i.usage.outputTokens;
  lines.push(
    "",
    `<sub>${i.filesReviewed} file${i.filesReviewed === 1 ? "" : "s"} · ${i.usage.calls} model call${i.usage.calls === 1 ? "" : "s"} · ${tokens.toLocaleString("en-US")} tokens${i.costUsd ? ` · $${i.costUsd.toFixed(4)} paid` : ""}${i.providers.length ? ` · ${i.providers.join(", ")}` : ""}</sub>`,
    `<!-- micronit:summary v1 ${Buffer.from(JSON.stringify(i.state)).toString("base64")} -->`,
  );
  return lines.join("\n");
}

function escapeData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function escapeProp(s: string): string {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/**
 * Findings as workflow-command annotations, for runs whose token cannot write
 * to the pull request (fork pull requests under the `pull_request` event).
 * Every value is escaped: an unescaped newline would let model- or
 * repository-controlled text start a workflow command of its own.
 */
export function formatAnnotations(findings: Finding[]): string[] {
  return findings.map((f) => {
    const level = f.severity === "critical" || f.severity === "high" ? "error" : "warning";
    const title = sanitize(`${SEVERITY_LABEL[f.severity]} · ${f.category}: ${f.title}`, 200);
    const props = [`file=${escapeProp(f.file)}`, `line=${f.startLine}`, `endLine=${f.line}`, `title=${escapeProp(title)}`];
    return `::${level} ${props.join(",")}::${escapeData(sanitize(f.body, 1500))}`;
  });
}
