import { makeIgnore, type Config } from "./config.ts";
import type { DiffFile } from "./types.ts";

/** Paths that are never approved automatically: they control the workflows and the review itself. */
export const NEVER_APPROVE = [".github/**", ".micronit.yml", ".micronit.yaml"];

export interface ApprovalInput {
  cfg: Config["approve"];
  /** All files that the pull request changes, before `paths.ignore` is applied. */
  allFiles: DiffFile[];
  /** Paths that a model read in this run or in an earlier complete run. */
  ignored: (path: string) => boolean;
  /** Findings of this run, posted or not. */
  findings: number;
  /** Earlier Micronit threads that are still open. */
  openThreads: number;
  incomplete?: string;
  filesSkipped: number;
  /** Possible defects that the detector raised, also the ones that verification turned down. */
  candidates: number;
  /** Candidates that no model could check, and parts that got no generative request. */
  unverified: number;
  triageSkipped: number;
  /** Highest classifier estimate of a defect across all runs on this pull request. Undefined if a part got no estimate. */
  risk?: number;
  draft: boolean;
}

/**
 * Decides if Micronit can approve. Each rule fails closed: a review that did
 * not read everything, or has no risk estimate, never approves.
 */
export function approvalDecision(i: ApprovalInput): { approve: boolean; reason: string } {
  const no = (reason: string) => ({ approve: false, reason });
  if (i.draft) return no("the pull request is a draft");
  if (i.incomplete) return no("the review is partial");
  if (i.findings > 0) return no("the review has findings");
  if (i.candidates > 0) return no("the review raised a possible defect and then rejected it, so a human must look");
  if (i.openThreads > 0) return no("earlier findings are still open");
  if (i.filesSkipped > 0 || i.unverified > 0 || i.triageSkipped > 0) return no("a model did not read or check all of the change");
  if (i.allFiles.length === 0) return no("the pull request changes no files");

  const never = makeIgnore([...NEVER_APPROVE, ...i.cfg.never]);
  const allowed = makeIgnore(i.cfg.allowUnreviewed);
  const blocked = i.allFiles.find((f) => never(f.path) || (f.oldPath !== undefined && never(f.oldPath)));
  if (blocked) return no(`\`${blocked.path.replace(/`/g, "")}\` is a path that needs a human review`);
  const unread = i.allFiles.find((f) => (i.ignored(f.path) || f.binary || f.status === "deleted") && !allowed(f.path));
  if (unread) return no(`\`${unread.path.replace(/`/g, "")}\` was not read by a model`);

  const lines = i.allFiles.reduce((n, f) => n + f.additions + f.deletions, 0);
  if (lines > i.cfg.maxChangedLines) return no(`the change has ${lines} lines, more than approve.max_changed_lines (${i.cfg.maxChangedLines})`);
  if (i.risk === undefined) return no("the decision model gave no risk estimate for a part of the change");
  if (i.risk >= i.cfg.maxRisk) return no(`the risk estimate is ${i.risk.toFixed(2)}, not below approve.max_risk (${i.cfg.maxRisk})`);
  return { approve: true, reason: `a complete review found no defect, the change has ${lines} line${lines === 1 ? "" : "s"}, and the risk estimate is ${i.risk.toFixed(2)}` };
}
