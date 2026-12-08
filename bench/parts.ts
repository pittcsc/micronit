/** The Martian pull requests cut into parts, exactly as bench/decision-eval.ts cuts them. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, makeIgnore, resolveDecision } from "../src/config.ts";
import { parseDiff, renderFileDiff, splitFile } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { Router } from "../src/llm.ts";
import { redactSecrets } from "../src/prompts.ts";
import type { DiffFile } from "../src/types.ts";
import { isHeldOut } from "./split.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const CACHE = join(HERE, ".cache");
export const RESULTS = join(HERE, "results");

export interface PrParts { url: string; comments: string[]; parts: { file: string; text: string; piece: DiffFile }[] }

export async function loadParts(split: string, partTokens: number): Promise<PrParts[]> {
  const dir = join(CACHE, "martian", "offline", "golden_comments");
  let all: { url: string; comments: { comment: string }[] }[] = [];
  for (const f of ["cal_dot_com", "discourse", "grafana", "keycloak", "sentry"]) all.push(...JSON.parse(readFileSync(join(dir, `${f}.json`), "utf8")));
  all = all.filter((g) => (split === "heldout" ? isHeldOut(g.url) : !isHeldOut(g.url)));
  const ignored = makeIgnore(defaultConfig().ignore);
  const out: PrParts[] = [];
  for (const g of all) {
    const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(g.url)!;
    const meta = JSON.parse(readFileSync(join(CACHE, "meta", `${m[1]}__${m[2]}__${m[3]}.json`), "utf8")) as { base: string; head: string };
    const repo = new Repo(join(CACHE, "repos", `${m[1]}__${m[2]}`));
    const files = parseDiff(await repo.diff(meta.base, meta.head)).filter((f) => !ignored(f.path) && !f.binary && f.status !== "deleted" && f.additions + f.deletions > 0);
    const parts: PrParts["parts"] = [];
    for (const file of files)
      for (const piece of splitFile(file, partTokens))
        parts.push({ file: file.path, piece, text: `File: ${file.path}\nNumbered lines are the new file; "+" marks added lines, "-" removed lines.\n\n${redactSecrets(renderFileDiff(piece))}` });
    out.push({ url: g.url, comments: g.comments.map((c) => c.comment), parts });
  }
  return out;
}

/** Decisions API requests cached by content, shared with bench/decision-eval.ts. */
export function decisionAsker(partTokens: number): { ask: (input: string, questions: Record<string, string>) => Promise<Record<string, number>>; save: () => void } {
  const decision = resolveDecision(defaultConfig(), process.env);
  if (!decision) throw new Error("GEMINI_API_KEY is required");
  const router = new Router([], { maxInputTokens: 1e12, maxOutputTokens: 1, maxCalls: 1e9, maxWaitSeconds: 0 }, process.env, { decision });
  const file = join(CACHE, `decision-answers-${partTokens}.json`);
  const answers: Record<string, Record<string, number>> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  let fresh = 0;
  const save = (): void => writeFileSync(file, JSON.stringify(answers));
  return {
    save,
    ask: async (input, questions) => {
      const id = createHash("sha256").update(JSON.stringify([input, questions])).digest("hex").slice(0, 24);
      if (answers[id]) return answers[id];
      for (let attempt = 0; attempt < 40; attempt++) {
        const got = await router.decideAll(input, questions);
        if (got) {
          answers[id] = got;
          if (++fresh % 20 === 0) save();
          return got;
        }
        if (!router.hasDecisionModel) throw new Error("the decision model stopped answering");
        await new Promise((r) => setTimeout(r, 6_000));
      }
      throw new Error("the decision model did not answer in time");
    },
  };
}
