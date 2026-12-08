export type Severity = "critical" | "high" | "medium" | "low";

export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low"];

export const CATEGORIES = [
  "security",
  "authorization",
  "logic",
  "concurrency",
  "regression",
  "performance",
  "edge-case",
  "data-integrity",
  "error-handling",
  "secret",
] as const;
export type Category = (typeof CATEGORIES)[number];

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  /** Line number in the new file (add, ctx). */
  newLine?: number;
  /** Line number in the old file (del, ctx). */
  oldLine?: number;
  text: string;
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  hunks: Hunk[];
  additions: number;
  deletions: number;
}

export interface Finding {
  file: string;
  /** First line of the range, in the new file. */
  startLine: number;
  /** Last line of the range, in the new file. This is the line the comment anchors to. */
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  /** What is wrong and the concrete failure scenario. */
  body: string;
  /** Replacement text for lines startLine..line, if the fix is small and certain. */
  suggestion?: string;
  /** 0..1, set by the verifier (static findings carry their own). */
  confidence: number;
  source: "llm" | "static";
  /** The model that reported the candidate. */
  detectedBy?: string;
  /** Decision-model probability that the finding is real, when one was asked. */
  screen?: number;
  /** Rule id for static findings. */
  rule?: string;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}
