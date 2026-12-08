import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, defaultConfig, makeIgnore, parseConfig, resolveProviders } from "../src/config.ts";

test("empty config gives defaults", () => {
  assert.deepEqual(parseConfig(undefined), defaultConfig());
  assert.deepEqual(parseConfig("# only a comment\n"), defaultConfig());
});

test("parses a full config", () => {
  const cfg = parseConfig(`
instructions: |
  Handlers under api/ must call requireRole.
paths:
  ignore: ["docs/**"]
review:
  min_severity: high
  min_confidence: 0.8
  max_comments: 3
  categories: [security, authorization]
providers:
  - groq
  - name: local
    base_url: http://localhost:8080/v1
    model: qwen
    api_key_env: ""
limits:
  max_calls_per_run: 5
static:
  disable_rules: [xss]
`);
  assert.match(cfg.instructions, /requireRole/);
  assert.equal(cfg.minSeverity, "high");
  assert.equal(cfg.maxComments, 3);
  assert.deepEqual(cfg.categories, ["security", "authorization"]);
  assert.deepEqual(cfg.providers.map((p) => p.name), ["groq", "local"]);
  assert.equal(cfg.limits.maxCallsPerRun, 5);
  assert.ok(cfg.ignore.includes("docs/**") && cfg.ignore.includes("**/node_modules/**"));
});

test("detection pass diversity settings parse, and default to the current behaviour", () => {
  assert.deepEqual([defaultConfig().detectPassModels, defaultConfig().detectPassContext], ["same", "all"]);
  const cfg = parseConfig("review: { detect_passes: 2, detect_pass_models: different, detect_pass_context: mixed }");
  assert.deepEqual([cfg.detectPasses, cfg.detectPassModels, cfg.detectPassContext], [2, "different", "mixed"]);
  const same = parseConfig("review: { detect_pass_models: same, detect_pass_context: all }");
  assert.deepEqual([same.detectPassModels, same.detectPassContext], ["same", "all"]);
});

test("rejects typos, bad values and unsafe provider URLs", () => {
  const bad = [
    "reveiw: {}",
    "review: { min_severity: urgent }",
    "review: { min_confidence: 7 }",
    "review: { detect_mode: aggressive }",
    "review: { categories: [style] }",
    "review: { detect_pass_models: other }",
    "review: { detect_pass_context: none }",
    "review: { detect_pass_context: true }",
    "providers: [nope]",
    "providers: [{ name: x, base_url: 'http://evil.example/v1', model: m }]",
    "providers: [{ name: x, model: m }]",
    "limits: { max_calls_per_run: -1 }",
    "instructions: [a, b]",
    "review: [1]",
    ": : :",
  ];
  for (const text of bad) assert.throws(() => parseConfig(text), ConfigError, text);
});

test("providers resolve from whichever keys are present, in preference order", () => {
  const cfg = defaultConfig();
  assert.deepEqual(resolveProviders(cfg, {}), []);
  const both = resolveProviders(cfg, { GROQ_API_KEY: "g", GEMINI_API_KEY: "k" });
  // Gemini expands into its model chain, each entry separately rate limited; other providers follow.
  assert.deepEqual(both.map((p) => p.name), ["gemini", "groq", "gemini:gemini-3.8-flash", "gemini:gemini-3.6-flash", "gemini:gemini-3.5-flash-lite", "gemini:gemini-3.1-flash-lite", "groq:qwen/qwen3.8-27b", "groq:openai/gpt-oss-20b"]);
  assert.deepEqual([both[0]!.model, both[2]!.model, both[2]!.apiKeyEnv], ["gemini-4-hydrogen", "gemini-3.8-flash", "GEMINI_API_KEY"]);
  assert.deepEqual([both[0]!.timeoutSeconds, both[2]!.timeoutSeconds], [60, 30]);
  assert.deepEqual(resolveProviders(cfg, { GEMINI_API_KEY: "k", MICRONIT_GEMINI_MODEL: "gemini-3.5-flash" }).map((p) => p.model), ["gemini-3.5-flash"]);
  assert.deepEqual(resolveProviders(cfg, { MICRONIT_OLLAMA: "1" }).map((p) => p.name), ["ollama"]);
  assert.equal(resolveProviders(cfg, { GROQ_API_KEY: "g", MICRONIT_GROQ_MODEL: "other" })[0]!.model, "other");
  // An explicit list keeps its order and drops entries whose key is missing.
  const explicit = parseConfig("providers: [groq, gemini]");
  assert.equal(resolveProviders(explicit, { GEMINI_API_KEY: "k" })[0]!.name, "gemini");
  assert.ok(resolveProviders(explicit, { GEMINI_API_KEY: "k" }).every((p) => p.name.startsWith("gemini")));
  const pinned = parseConfig("providers: [{ name: gemini, model: gemini-3.5-flash }]");
  assert.deepEqual(resolveProviders(pinned, { GEMINI_API_KEY: "k" }).map((p) => p.model), ["gemini-3.5-flash"]);
});

test("ignore globs", () => {
  const ignored = makeIgnore(["**/node_modules/**", "**/*.lock", "docs/**", "src/*.gen.ts"]);
  for (const p of ["node_modules/a/b.js", "web/node_modules/x.js", "yarn.lock", "a/b/Cargo.lock", "docs/a/b.md", "src/api.gen.ts"]) assert.ok(ignored(p), p);
  for (const p of ["src/a.ts", "src/deep/api.gen.ts", "mydocs/a.md", "lockfile.ts"]) assert.ok(!ignored(p), p);
});

test("paid models need a profile and a cap; the free profile never resolves one", () => {
  const env = { OPENROUTER_API_KEY: "k" };
  const names = (yaml: string) => resolveProviders(parseConfig(yaml), env).map((p) => p.name);
  assert.deepEqual(names(""), ["openrouter", "openrouter:recursive/flint-v1.1:free"]);
  const withPaid = names("budget:\n  profile: budget\n  max_usd_per_review: 0.05\n");
  assert.ok(withPaid.includes("openrouter-paid") && withPaid.includes("openrouter-paid:deepseek/deepseek-v4-flash"));
  const cfg = parseConfig("budget:\n  profile: quality\n  max_usd_per_review: 0.05\n");
  assert.deepEqual([cfg.budget.maxUsdPerPr, resolveProviders(cfg, env).find((p) => p.name === "openrouter-paid")!.outputPrice], [0.2, 0.36]);
  assert.throws(() => parseConfig("budget:\n  profile: budget\n"), /max_usd_per_review/);
  // A custom paid provider with no prices cannot be costed, so it is not used.
  const custom = parseConfig("budget: { profile: budget, max_usd_per_review: 1 }\nproviders: [{ name: x, base_url: https://x.example/v1, model: m, api_key_env: OPENROUTER_API_KEY, paid: true }]");
  assert.deepEqual(resolveProviders(custom, env), []);
});

test("detect_mode defaults to balanced and accepts recall", () => {
  assert.equal(defaultConfig().detectMode, "balanced");
  assert.equal(parseConfig("review: { max_comments: 3 }").detectMode, "balanced");
  assert.equal(parseConfig("review: { detect_mode: recall }").detectMode, "recall");
});

test("approve is off by default; its keys are validated", () => {
  assert.equal(parseConfig(undefined).approve.mode, "off");
  const c = parseConfig("approve:\n  mode: safe\n  max_changed_lines: 80\n  max_risk: 0.1\n  never: ['migrations/**']\n  allow_unreviewed: ['**/*.png']\n");
  assert.deepEqual(c.approve, { mode: "safe", maxChangedLines: 80, maxRisk: 0.1, never: ["migrations/**"], allowUnreviewed: ["**/*.png"] });
  assert.throws(() => parseConfig("approve:\n  mode: always\n"), ConfigError);
  assert.throws(() => parseConfig("approve:\n  auto: true\n"), ConfigError);
});
