/**
 * Can the decision model tell, from a diff alone, that a change has a defect
 * and of which type? Uses no generative calls.
 *
 *   node --experimental-strip-types bench/triage.ts
 */
import { defaultConfig, resolveDecision } from "../src/config.ts";
import { parseDiff, renderFileDiff } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { Router } from "../src/llm.ts";
import { TRIAGE_QUESTIONS } from "../src/review.ts";
import { makeRepo } from "../test/helpers.ts";
import { CASES } from "./cases.ts";

const decision = resolveDecision(defaultConfig(), process.env);
if (!decision) throw new Error("GEMINI_API_KEY is required");
const router = new Router([], { maxInputTokens: 5e6, maxOutputTokens: 1, maxCalls: 5000, maxWaitSeconds: 0 }, process.env, { decision, log: (m) => console.error(m) });
const rows: { name: string; buggy: boolean; max: number; scores: string }[] = [];
for (const c of CASES) {
  const { dir, shas } = makeRepo([c.base, c.head]);
  const files = parseDiff(await new Repo(dir).diff(shas[0]!, shas[1]!));
  const diff = files.map(renderFileDiff).join("\n\n");
  const ps: number[] = [];
  for (const q of Object.values(TRIAGE_QUESTIONS)) {
    let p: number | undefined;
    for (let i = 0; i < 10 && p === undefined; i++) {
      p = await router.decide(`Diff of a pull request. Numbered lines are the new file; "+" marks added lines, "-" removed lines.\n\n${diff}`, q);
      if (p === undefined) await new Promise((r) => setTimeout(r, 6_000));
    }
    ps.push(p ?? NaN);
  }
  rows.push({ name: c.name, buggy: c.bugs.length > 0, max: Math.max(...ps), scores: ps.map((p) => p.toFixed(2)).join(" ") });
}
rows.sort((a, b) => b.max - a.max);
console.log(`columns: ${Object.keys(TRIAGE_QUESTIONS).join(" ")}`);
for (const r of rows) console.log(`${r.max.toFixed(2)}  ${r.buggy ? "BUGGY" : "clean"}  ${r.name.padEnd(46)} ${r.scores}`);
console.log(`${router.usage.calls} calls, ${router.usage.inputTokens} input tokens`);
