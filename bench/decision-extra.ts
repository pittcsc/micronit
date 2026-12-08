/**
 * Two more passes over the same parts as bench/decision-eval.ts. Neither sees a known defect.
 *  - all16: every specific hypothesis on every part, with no static selection.
 *  - opposite: the four general questions asked the other way round ("is it free of ...").
 *    A model that is sure gives p and 1 - p; the distance from that is a sign that it is not sure.
 *
 *   node --experimental-strip-types bench/decision-extra.ts [--split dev]
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HYPOTHESES } from "./hypotheses.ts";
import { decisionAsker, loadParts, RESULTS } from "./parts.ts";

const { values: args } = parseArgs({ options: { split: { type: "string", default: "dev" } } });
const OPPOSITE = {
  security: "Is the added code free of security defects: no injection, no path traversal, no missing or bypassable authorization check, and no trust in data that the client controls? Answer no if it has such a defect.",
  logic: "Does the added code behave correctly: right conditions and operators, right boundaries, null and empty cases handled, and no lost errors? Answer no if it has such a defect.",
  concurrency: "Is the added code safe under concurrent use: no race condition, no lost update, no missing lock or transaction, and every asynchronous operation awaited? Answer no if it has such a defect.",
  regression: "Does this change preserve the behaviour that existing callers depend on, and keep every safeguard that the earlier code had? Answer no if it breaks behaviour or removes a safeguard.",
};
const { ask, save } = decisionAsker(2500);
const rows: { all16: Record<string, number>; opposite: Record<string, number> }[] = [];
const prs = await loadParts(args.split!, 2500);
for (const pr of prs) {
  for (const p of pr.parts) {
    const all16 = await ask(p.text, Object.fromEntries(HYPOTHESES.map((h) => [h.key, h.question])));
    const opposite = await ask(p.text, OPPOSITE);
    rows.push({ all16, opposite });
  }
  console.error(`  ${pr.url.replace("https://github.com/", "").padEnd(58)} ${pr.parts.length} parts`);
}
save();
writeFileSync(join(RESULTS, `decision-extra-${args.split}.json`), JSON.stringify(rows));
console.log(`${rows.length} parts written`);
