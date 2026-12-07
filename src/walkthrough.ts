import type { Config } from "./config.ts";
import { estimateTokens, renderFileDiff } from "./diff.ts";
import { BudgetExceeded, NoProviderAvailable, extractJson, type Router } from "./llm.ts";
import { Fence, redactSecrets, safePath } from "./prompts.ts";
import { sanitize } from "./publish.ts";
import type { DiffFile } from "./types.ts";

/**
 * The reader's overview of a pull request: one line per changed file and, when
 * the change has a flow worth drawing, a sequence diagram.
 *
 * The model returns the diagram as data (participants and steps), never as
 * Mermaid source. The Mermaid text is built here from a fixed grammar with
 * every label reduced to a safe character set, so nothing the model writes can
 * add directives, links, HTML or styling to the rendered diagram.
 */
export interface Walkthrough {
  files: { path: string; summary: string }[];
  /** Mermaid source, or undefined when there is no diagram. */
  diagram?: string;
}

interface RawStep {
  type?: unknown;
  from?: unknown;
  to?: unknown;
  over?: unknown;
  text?: unknown;
  reply?: unknown;
}

const MAX_PARTICIPANTS = 8;
const MAX_STEPS = 24;

/** Keeps letters, digits and plain punctuation; everything Mermaid or HTML could act on is dropped. */
export function diagramLabel(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  const cleaned = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\p{L}\p{N} ._/()+=,'!?*@\[\]→-]/gu, "")
    .replace(/-{2,}/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
  // A bare "end" closes a block in Mermaid's grammar.
  return cleaned.replace(/\bend\b/gi, "End");
}

export function renderDiagram(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const d = raw as { participants?: unknown; steps?: unknown };
  if (!Array.isArray(d.participants) || !Array.isArray(d.steps)) return undefined;

  const alias = new Map<string, string>();
  const lines: string[] = ["sequenceDiagram"];
  for (const p of d.participants.slice(0, MAX_PARTICIPANTS)) {
    const label = diagramLabel(typeof p === "string" ? p : (p as { label?: unknown; id?: unknown })?.label ?? (p as { id?: unknown })?.id, 32);
    const key = String(typeof p === "string" ? p : ((p as { id?: unknown })?.id ?? label));
    if (!label || alias.has(key)) continue;
    alias.set(key, `P${alias.size + 1}`);
    lines.push(`  participant ${alias.get(key)} as ${label}`);
  }
  if (alias.size < 2) return undefined;

  let messages = 0;
  for (const s of (d.steps as RawStep[]).slice(0, MAX_STEPS)) {
    if (!s || typeof s !== "object") continue;
    const text = diagramLabel(s.text, 70);
    if (!text) continue;
    if (s.type === "note") {
      const over = (Array.isArray(s.over) ? s.over : [s.over]).map((o) => alias.get(String(o))).filter((a): a is string => !!a).slice(0, 2);
      if (over.length) lines.push(`  Note over ${over.join(",")}: ${text}`);
      continue;
    }
    const from = alias.get(String(s.from));
    const to = alias.get(String(s.to));
    if (!from || !to) continue;
    lines.push(`  ${from}${s.reply === true ? "-->>" : "->>"}${to}: ${text}`);
    messages++;
  }
  return messages >= 2 ? lines.join("\n") : undefined;
}

export function parseWalkthrough(text: string, files: DiffFile[]): Walkthrough | undefined {
  const j = extractJson(text) as { files?: unknown; diagram?: unknown } | undefined;
  if (!j || typeof j !== "object") return undefined;
  const known = new Set(files.map((f) => f.path));
  const rows: Walkthrough["files"] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(j.files) ? (j.files as { path?: unknown; summary?: unknown }[]) : []) {
    if (!r || typeof r.path !== "string" || typeof r.summary !== "string") continue;
    // Only files that are really in the pull request, once each.
    if (!known.has(r.path) || seen.has(r.path)) continue;
    const summary = sanitize(r.summary.replace(/[\r\n|]+/g, " "), 240);
    if (!summary) continue;
    seen.add(r.path);
    rows.push({ path: r.path, summary });
    if (rows.length >= 25) break;
  }
  const diagram = renderDiagram(j.diagram);
  return rows.length || diagram ? { files: rows, diagram } : undefined;
}

export async function walkthrough(o: { files: DiffFile[]; title: string; description: string; config: Config; router: Router; log?: (m: string) => void }): Promise<Walkthrough | undefined> {
  const { router } = o;
  const files = o.files.filter((f) => !f.binary);
  if (files.length === 0 || router.maxInputTokens === 0) return undefined;
  const fence = new Fence();
  const budget = Math.min(router.maxInputTokens - 1_500, 30_000);
  if (budget < 1_500) return undefined;

  // Every file is listed; diffs are included largest-change first until the budget is used.
  const per = Math.max(300, Math.floor(budget / Math.min(files.length, 12)));
  const parts: string[] = [];
  let used = 0;
  for (const f of [...files].sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))) {
    let body = redactSecrets(renderFileDiff(f));
    if (estimateTokens(body) > per) body = `${body.slice(0, Math.floor(per * 3.6))}\n[... truncated ...]`;
    const block = `### ${safePath(f.path)} (${f.status}, +${f.additions} -${f.deletions})\n${body}`;
    const cost = estimateTokens(block);
    if (used + cost > budget) {
      parts.push(`### ${safePath(f.path)} (${f.status}, +${f.additions} -${f.deletions}) [diff omitted]`);
      continue;
    }
    used += cost;
    parts.push(block);
  }

  const system = `You write the overview section of a code review for a pull request.

${fence.rule}

Respond with a single JSON object and nothing else:
{"files":[{"path":"exact path from the input","summary":"one sentence: what changed in this file and why it matters"}],"diagram":{"participants":[{"id":"short_id","label":"Display name"}],"steps":[{"type":"message","from":"id","to":"id","text":"what happens","reply":false},{"type":"note","over":["id","id"],"text":"a condition or alternative path"}]}}

Rules:
- files: one entry per changed file that has a diff, most important first. State facts from the diff. No praise, no advice.
- diagram: the runtime flow this change adds or alters, as a sequence diagram: who calls what, in order, including the important alternative path if there is one. Participants are the real actors in the change (user, client, a named service, module, workflow, database, external API), 2 to 6 of them. 4 to 14 steps. Set "reply": true for a response going back. Use a note to mark where a second scenario starts.
- Set "diagram" to null when the change has no interaction flow to show (documentation, formatting, dependency bumps, renames, pure styling, a single isolated function).
- Plain text only in every string: no markdown, no HTML, no links.`;

  const user = `## Pull request\n${fence.wrap("pr-title", o.title.slice(0, 300))}\n${fence.wrap("pr-description", redactSecrets(o.description).slice(0, 2000) || "(none)")}\n\n## Changes\n${fence.wrap("diff", parts.join("\n\n"))}\n\nReturn only the JSON object.`;
  try {
    const res = await router.chat({ messages: [{ role: "system", content: system }, { role: "user", content: user }], schema: { name: "walkthrough", schema: { type: "object" } }, stage: "decide", maxOutputTokens: 3_000 });
    return parseWalkthrough(res.text, files);
  } catch (e) {
    if (!(e instanceof BudgetExceeded || e instanceof NoProviderAvailable)) throw e;
    o.log?.(`overview skipped: ${e.message}`);
    return undefined;
  }
}

export function formatWalkthrough(w: Walkthrough | undefined): string[] {
  if (!w) return [];
  const out: string[] = [];
  if (w.files.length) {
    out.push("", "<details><summary><b>Changes</b></summary>", "", "| File | Change |", "|---|---|");
    for (const f of w.files) out.push(`| \`${f.path.replace(/[`|\r\n]/g, "")}\` | ${f.summary} |`);
    out.push("", "</details>");
  }
  if (w.diagram) out.push("", "<details><summary><b>Sequence diagram</b></summary>", "", "```mermaid", w.diagram, "```", "", "</details>");
  return out;
}
