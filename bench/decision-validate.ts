/**
 * Checks the evaluation labels of bench/decision-eval.ts with means that do not
 * use the decision model:
 *  - a second model (a generative one) is asked if each known defect is in the
 *    part it was assigned to, and in one other part of the same pull request;
 *  - a lexical test counts the code identifiers of the defect text that are in each;
 *  - the second model names the hypotheses that describe each defect.
 *
 *   node --experimental-strip-types bench/decision-validate.ts [--split dev] [--provider nvidia]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultConfig, resolveProviders } from "../src/config.ts";
import { extractJson, Router } from "../src/llm.ts";
import { HYPOTHESES } from "./hypotheses.ts";
import { CACHE, loadParts, RESULTS } from "./parts.ts";

const { values: args } = parseArgs({ options: { split: { type: "string", default: "dev" }, provider: { type: "string", default: "nvidia" } } });
const data = JSON.parse(readFileSync(join(RESULTS, `decision-eval-${args.split}.json`), "utf8")) as { partRows: { pr: string }[]; defectRows: { pr: string; index: number; text: string; part: number | null; patterns: string[] }[] };
const prs = await loadParts(args.split!, 2500);
const texts = prs.flatMap((pr) => pr.parts.map((p) => p.text));
if (texts.length !== data.partRows.length) throw new Error(`parts do not line up: ${texts.length} against ${data.partRows.length}`);

const providers = resolveProviders(defaultConfig(), process.env).filter((p) => p.name === args.provider);
if (providers.length === 0) throw new Error(`no key for provider ${args.provider}`);
const router = new Router(providers, { maxInputTokens: 1e12, maxOutputTokens: 1e9, maxCalls: 1e9, maxWaitSeconds: 3600 }, process.env, { log: (m) => /failed/.test(m) && console.error(`    ${m.slice(0, 140)}`) });
const cacheFile = join(CACHE, `validate-${args.provider}.json`);
const cache: Record<string, unknown> = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, "utf8")) : {};
async function gen<T>(key: string, system: string, user: string): Promise<T | undefined> {
  if (key in cache) return cache[key] as T;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await router.chat({ messages: [{ role: "system", content: system }, { role: "user", content: user }], stage: "verify", maxOutputTokens: 1500 });
      const json = extractJson(res.text) as T | undefined;
      if (json) {
        cache[key] = json;
        writeFileSync(cacheFile, JSON.stringify(cache));
        return json;
      }
    } catch (e) {
      console.error(`    ${(e as Error).message.slice(0, 120)}`);
    }
  }
  return undefined;
}

/** Code-like words in a defect description: names with a capital inside, an underscore, a dot or a slash. */
const identifiers = (text: string): string[] => [...new Set(text.match(/[A-Za-z_][\w./-]{3,}/g) ?? [])].filter((w) => /[a-z][A-Z]|_|\.\w|\//.test(w)).map((w) => w.split("/").pop()!.replace(/\.$/, ""));
const lexical = (text: string, part: string): number | null => {
  const ids = identifiers(text);
  return ids.length ? ids.filter((w) => part.includes(w)).length / ids.length : null;
};

let seed = 4242;
const rand = (): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const LOCATE = 'You get a defect that a reviewer reported for a pull request, and one part of that pull request\'s diff. Decide if the code that has this defect is in the part shown. Reply with JSON only: {"present": true or false}.';
const LABEL = `You get a defect that a reviewer reported. Choose every kind of problem from this list that describes it. Reply with JSON only: {"kinds": ["key", ...]}. Use only these keys:\n${HYPOTHESES.map((h) => `${h.key}: ${h.question.split("?")[0]}?`).join("\n")}`;

const rows: { defect: string; assigned: boolean | null; control: boolean | null; lexAssigned: number | null; lexControl: number | null; labelsDecision: string[]; labelsSecond: string[] | null }[] = [];
const offsets: number[] = [];
let o = 0;
for (const pr of prs) { offsets.push(o); o += pr.parts.length; }
for (const d of data.defectRows) {
  const prIndex = prs.findIndex((p) => p.url === d.pr);
  const pr = prs[prIndex]!;
  const id = `${d.pr}#${d.index}`;
  let assigned: boolean | null = null, control: boolean | null = null, lexAssigned: number | null = null, lexControl: number | null = null;
  if (d.part !== null) {
    const others = pr.parts.map((_, i) => offsets[prIndex]! + i).filter((i) => i !== d.part);
    const other = others.length ? others[Math.floor(rand() * others.length)]! : null;
    assigned = (await gen<{ present?: boolean }>(`loc:${id}:${d.part}`, LOCATE, `Reported defect:\n${d.text}\n\nDiff part:\n${texts[d.part]}`))?.present ?? null;
    lexAssigned = lexical(d.text, texts[d.part]!);
    if (other !== null) {
      control = (await gen<{ present?: boolean }>(`loc:${id}:${other}`, LOCATE, `Reported defect:\n${d.text}\n\nDiff part:\n${texts[other]}`))?.present ?? null;
      lexControl = lexical(d.text, texts[other]!);
    }
  }
  const kinds = (await gen<{ kinds?: unknown }>(`lab:${id}`, LABEL, `Reported defect:\n${d.text}`))?.kinds;
  rows.push({ defect: id, assigned, control, lexAssigned, lexControl, labelsDecision: d.patterns, labelsSecond: Array.isArray(kinds) ? kinds.filter((k): k is string => typeof k === "string" && HYPOTHESES.some((h) => h.key === k)) : null });
  if (rows.length % 10 === 0) console.error(`  ${rows.length}/${data.defectRows.length}`);
}
writeFileSync(join(RESULTS, `decision-validate-${args.split}.json`), JSON.stringify(rows, null, 1));

const loc = rows.filter((r) => r.assigned !== null);
const ctl = rows.filter((r) => r.control !== null);
const lex = rows.filter((r) => r.lexAssigned !== null && r.lexControl !== null);
const lab = rows.filter((r) => r.labelsSecond !== null && (r.labelsDecision.length > 0 || r.labelsSecond!.length > 0));
const jaccard = lab.map((r) => { const a = new Set(r.labelsDecision), b = new Set(r.labelsSecond!); const inter = [...a].filter((k) => b.has(k)).length; return inter / (a.size + b.size - inter || 1); });
console.log(`second model (${providers[0]!.model})`);
console.log(`  defect is in its assigned part:      ${loc.filter((r) => r.assigned).length}/${loc.length}`);
console.log(`  defect is in a random other part:    ${ctl.filter((r) => r.control).length}/${ctl.length}`);
console.log(`lexical: share of the defect's identifiers that are in the part (${lex.length} defects with identifiers)`);
console.log(`  assigned part mean ${(lex.reduce((n, r) => n + r.lexAssigned!, 0) / Math.max(1, lex.length)).toFixed(2)}, random other part mean ${(lex.reduce((n, r) => n + r.lexControl!, 0) / Math.max(1, lex.length)).toFixed(2)}; assigned higher for ${lex.filter((r) => r.lexAssigned! > r.lexControl!).length}, lower for ${lex.filter((r) => r.lexAssigned! < r.lexControl!).length}`);
console.log(`hypothesis labels, decision model against second model (${lab.length} defects)`);
console.log(`  share one label or more: ${lab.filter((r) => r.labelsDecision.some((k) => r.labelsSecond!.includes(k))).length}/${lab.length}; mean Jaccard ${(jaccard.reduce((a, b) => a + b, 0) / Math.max(1, jaccard.length)).toFixed(2)}; top decision label is in the second model's set: ${lab.filter((r) => r.labelsDecision[0] && r.labelsSecond!.includes(r.labelsDecision[0])).length}/${lab.filter((r) => r.labelsDecision[0]).length}`);
