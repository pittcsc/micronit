import { parse as parseYaml } from "yaml";
import { CATEGORIES, SEVERITIES, type Category, type Severity } from "./types.ts";

export interface ProviderConfig {
  name: string;
  baseUrl: string;
  model: string;
  /** Model for the verification stage; defaults to `model`. */
  verifyModel?: string;
  /** Cheaper model for simple steps (is an earlier finding fixed, the overview); defaults to `model`. */
  decisionModel?: string;
  /**
   * More models on the same endpoint and key, tried in order after `model`.
   * Free tiers cap each model separately, so a chain multiplies the daily allowance.
   */
  fallbackModels?: (string | FallbackModel)[];
  /**
   * How capable the model is. The router gives detection to the strongest
   * model that is available and keeps light models for simple steps.
   */
  tier?: Tier;
  /** The provider charges for this model. It is used only when a spending cap permits it. */
  paid?: boolean;
  /** US dollars for 1,000,000 input and output tokens. Needed for a paid model. */
  inputPrice?: number;
  outputPrice?: number;
  /** Name of the environment variable holding the key. Empty for keyless local servers. */
  apiKeyEnv: string;
  /** Requests per minute the client allows itself. */
  rpm: number;
  /** Input tokens per minute the client allows itself. */
  tpm: number;
  /** Largest prompt, in tokens, this provider is sent. */
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Sent as `reasoning_effort` when set. Lower values make reasoning models faster and cheaper. */
  reasoningEffort?: "low" | "medium" | "high";
  /** Seconds to wait for one reply before treating the request as failed. */
  timeoutSeconds?: number;
  /** "json_schema" (strict), "json_object", or "none" (prompt-only). */
  structured: "json_schema" | "json_object" | "none";
}

/**
 * Free-tier presets. Limits are deliberately a little under the published
 * numbers; they are a client-side throttle, and the server's 429 is still
 * honoured. Checked 2026-12; providers change these often, so every field can
 * be overridden in `.micronit.yml`.
 */
export type Tier = "strong" | "standard" | "light";
export interface FallbackModel {
  model: string;
  tier?: Tier;
  inputPrice?: number;
  outputPrice?: number;
}

export const PROVIDER_PRESETS: Record<string, ProviderConfig> = {
  gemini: {
    name: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-4-hydrogen",
    // Measured 2026-12: the free tier gives each strong model 20 requests a day
    // (gemini-3.5-flash shares the gemini-3.6-flash quota). The strong model is
    // kept for detection; verification uses the decision model and a lite model.
    tier: "strong",
    fallbackModels: [
      { model: "gemini-3.8-flash", tier: "standard" },
      { model: "gemini-3.6-flash", tier: "standard" },
      { model: "gemini-3.5-flash-lite", tier: "light" },
      { model: "gemini-3.1-flash-lite", tier: "light" },
    ],
    timeoutSeconds: 60,
    apiKeyEnv: "GEMINI_API_KEY",
    rpm: 8,
    tpm: 200_000,
    maxInputTokens: 120_000,
    maxOutputTokens: 8_000,
    structured: "json_object",
  },
  cerebras: {
    name: "cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    model: "gpt-oss-120b",
    tier: "strong",
    apiKeyEnv: "CEREBRAS_API_KEY",
    rpm: 5,
    tpm: 28_000,
    maxInputTokens: 22_000,
    maxOutputTokens: 6_000,
    structured: "json_object",
  },
  groq: {
    name: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-120b",
    // Measured 2026-12: each model has its own limit of tokens per day.
    tier: "strong",
    fallbackModels: [{ model: "qwen/qwen3.8-27b", tier: "standard" }, { model: "openai/gpt-oss-20b", tier: "light" }],
    apiKeyEnv: "GROQ_API_KEY",
    rpm: 25,
    tpm: 7_500,
    maxInputTokens: 4_500,
    maxOutputTokens: 3_000,
    // Measured: Groq's JSON mode refused 7 of 30 replies ("Failed to generate JSON").
    // The same prompts without it gave valid JSON, which Micronit validates itself.
    structured: "none",
  },
  nvidia: {
    name: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    // Listed by the NVIDIA API on 2026-12-08. Free developer access is for
    // trial and development; read NVIDIA's terms before production use.
    // Measured on the local suite: the two models found the same defects, but
    // Nemotron took 31 s for each pull request with no failed request, and Kimi
    // took 149 s with 39 failed requests. See docs/BENCHMARK.md.
    model: "nvidia/nemotron-3-ultra-550b-a55b",
    tier: "strong",
    fallbackModels: [{ model: "moonshotai/kimi-k3.1-pro", tier: "strong" }],
    apiKeyEnv: "NVIDIA_API_KEY",
    // Measured: a reasoning model here took 24 seconds for a very small request.
    timeoutSeconds: 300,
    rpm: 30,
    tpm: 200_000,
    maxInputTokens: 60_000,
    maxOutputTokens: 8_000,
    structured: "none",
  },
  openrouter: {
    name: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    // Listed as free by the OpenRouter API on 2026-12-08; it does not list JSON mode for this model.
    model: "nvidia/nemotron-3-ultra-550b-a55b:free",
    tier: "strong",
    fallbackModels: [{ model: "recursive/flint-v1.1:free", tier: "standard" }],
    apiKeyEnv: "OPENROUTER_API_KEY",
    rpm: 15,
    tpm: 200_000,
    maxInputTokens: 60_000,
    maxOutputTokens: 6_000,
    structured: "none",
  },
  // Paid models. Used only when budget.profile is not "free" and a spending cap is set.
  // Prices are those the OpenRouter API listed on 2026-12-08, in dollars for 1M tokens.
  "openrouter-paid": {
    name: "openrouter-paid",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "openai/gpt-oss-120b",
    tier: "strong",
    paid: true,
    inputPrice: 0.09,
    outputPrice: 0.36,
    fallbackModels: [{ model: "deepseek/deepseek-v4-flash", tier: "standard", inputPrice: 0.09, outputPrice: 0.18 }],
    apiKeyEnv: "OPENROUTER_API_KEY",
    rpm: 60,
    tpm: 1_000_000,
    maxInputTokens: 60_000,
    maxOutputTokens: 8_000,
    structured: "json_object",
  },
  ollama: {
    name: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:7b",
    apiKeyEnv: "",
    rpm: 600,
    tpm: 10_000_000,
    maxInputTokens: 6_000,
    maxOutputTokens: 4_000,
    structured: "json_object",
  },
};

export const DETECT_MODES = ["balanced", "recall"] as const;
export type DetectMode = (typeof DETECT_MODES)[number];

export interface Config {
  instructions: string;
  ignore: string[];
  minSeverity: Severity;
  minConfidence: number;
  maxComments: number;
  /** Rounds of extra code lookups the verifier may make per candidate. */
  maxLookupRounds: number;
  /** Largest detection request, in tokens. A large pull request is split into several requests of this size. */
  detectChunkTokens: number;
  /** Detection passes per chunk (1-3). Pass 1 is general; passes 2 and 3 each look for one family of defect. */
  detectPasses: number;
  /** "recall" asks the detector to over-report and leaves filtering to the later stages. */
  detectMode: DetectMode;
  /** "different": passes after the first prefer a model other than the one that answered the first pass of the chunk. */
  detectPassModels: "same" | "different";
  /** "mixed": the second pass of each chunk gets the diff only, without retrieved repository context. */
  detectPassContext: "all" | "mixed";
  categories: Category[];
  suggestions: boolean;
  /** Per-file change table in the summary comment. */
  summary: boolean;
  /** Sequence diagram in the summary comment. */
  diagram: boolean;
  resolveOutdated: boolean;
  skipDrafts: boolean;
  /** Automatic approval. Off by default. */
  approve: { mode: "off" | "safe"; maxChangedLines: number; maxRisk: number; never: string[]; allowUnreviewed: string[] };
  skipAuthors: string[];
  /** Ordered fallback chain. Empty means "every preset whose key is present". */
  providers: ProviderConfig[];
  limits: {
    maxInputTokensPerRun: number;
    maxOutputTokensPerRun: number;
    maxCallsPerRun: number;
    /** Cumulative cap across all runs on one PR; tracked in the summary comment. */
    maxTokensPerPr: number;
    maxFiles: number;
    maxCandidates: number;
    /** Longest the run will wait on rate limits in total, in seconds. */
    maxWaitSeconds: number;
  };
  /**
   * Decision model: a classifier that answers yes/no with a probability and no
   * generated text. `gate` drops a candidate before the (much more expensive)
   * generative verification when the probability that it is real is below it.
   * `accept` is the probability needed to publish on the decision model alone,
   * which happens only when no generative model can be reached.
   * Defaults come from bench/calibrate.ts: every real defect scored 0.92 or
   * more, and 20 of 21 false claims scored 0.25 or less.
   */
  decision: { enabled: boolean; gate: number; accept: number; triage: boolean; skipBelow: number };
  /**
   * Spending. "free" never calls a paid model. "budget" calls one only when no
   * free model can take a detection or verification request. "quality" calls
   * paid models first. The caps are hard: a request that could go over is not sent.
   */
  budget: { profile: "free" | "budget" | "quality"; maxUsdPerReview: number; maxUsdPerPr: number };
  static: { enabled: boolean; disableRules: string[] };
  context: { enabled: boolean; maxTokens: number };
}

export const DEFAULT_IGNORE = [
  "**/node_modules/**",
  "**/vendor/**",
  "**/dist/**",
  "**/build/**",
  "**/*.min.js",
  "**/*.min.css",
  "**/*.map",
  "**/*.lock",
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/go.sum",
  "**/*.snap",
  "**/*.svg",
  "**/*.pb.go",
  "**/*_pb2.py",
  "**/*.generated.*",
];

export function defaultConfig(): Config {
  return {
    instructions: "",
    ignore: [...DEFAULT_IGNORE],
    minSeverity: "medium",
    minConfidence: 0.7,
    maxComments: 8,
    maxLookupRounds: 2,
    detectChunkTokens: 12_000,
    detectPasses: 1,
    detectMode: "balanced",
    detectPassModels: "same",
    detectPassContext: "all",
    categories: [...CATEGORIES],
    suggestions: true,
    summary: true,
    diagram: true,
    resolveOutdated: true,
    skipDrafts: true,
    skipAuthors: ["dependabot[bot]", "renovate[bot]"],
    providers: [],
    limits: {
      maxInputTokensPerRun: 400_000,
      maxOutputTokensPerRun: 40_000,
      maxCallsPerRun: 40,
      maxTokensPerPr: 3_000_000,
      maxFiles: 60,
      maxCandidates: 15,
      maxWaitSeconds: 240,
    },
    decision: { enabled: true, gate: 0.3, accept: 0.9, triage: true, skipBelow: 0 },
    budget: { profile: "free", maxUsdPerReview: 0, maxUsdPerPr: 0 },
    static: { enabled: true, disableRules: [] },
    context: { enabled: true, maxTokens: 12_000 },
    approve: { mode: "off", maxChangedLines: 300, maxRisk: 0.2, never: [], allowUnreviewed: [] },
  };
}

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;

function obj(v: unknown, where: string): Obj {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError(`${where} must be a mapping`);
  return v as Obj;
}

function num(o: Obj, key: string, where: string, fallback: number, min: number, max: number): number {
  const v = o[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    throw new ConfigError(`${where}.${key} must be a number between ${min} and ${max}`);
  return v;
}

function bool(o: Obj, key: string, where: string, fallback: boolean): boolean {
  const v = o[key];
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") throw new ConfigError(`${where}.${key} must be true or false`);
  return v;
}

function strList(o: Obj, key: string, where: string, fallback: string[]): string[] {
  const v = o[key];
  if (v === undefined) return fallback;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new ConfigError(`${where}.${key} must be a list of strings`);
  return v as string[];
}

function oneOf<T extends string>(o: Obj, key: string, where: string, fallback: T, allowed: readonly T[]): T {
  const v = o[key];
  if (v === undefined) return fallback;
  if (typeof v !== "string" || !allowed.includes(v as T))
    throw new ConfigError(`${where}.${key} must be one of: ${allowed.join(", ")}`);
  return v as T;
}

function unknownKeys(o: Obj, allowed: string[], where: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new ConfigError(`unknown key ${where ? `${where}.` : ""}${k}`);
  }
}

function parseProvider(raw: unknown, i: number): ProviderConfig {
  const where = `providers[${i}]`;
  if (typeof raw === "string") {
    const preset = PROVIDER_PRESETS[raw];
    if (!preset) throw new ConfigError(`${where}: unknown provider "${raw}" (known: ${Object.keys(PROVIDER_PRESETS).join(", ")})`);
    return { ...preset };
  }
  const o = obj(raw, where);
  unknownKeys(o, ["name", "base_url", "model", "verify_model", "decision_model", "fallback_models", "tier", "paid", "input_price", "output_price", "api_key_env", "rpm", "tpm", "max_input_tokens", "max_output_tokens", "structured", "reasoning_effort", "timeout_seconds"], where);
  if (typeof o.name !== "string" || !o.name) throw new ConfigError(`${where}.name is required`);
  const preset = PROVIDER_PRESETS[o.name];
  const str = (key: string, fallback: string | undefined): string | undefined => {
    const v = o[key];
    if (v === undefined) return fallback;
    if (typeof v !== "string") throw new ConfigError(`${where}.${key} must be a string`);
    return v;
  };
  const baseUrl = str("base_url", preset?.baseUrl);
  const model = str("model", preset?.model);
  if (!baseUrl || !model) throw new ConfigError(`${where}: a custom provider needs base_url and model`);
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConfigError(`${where}.base_url is not a valid URL`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  // A key sent over plain HTTP is readable by anything on the path.
  if (url.protocol !== "https:" && !local) throw new ConfigError(`${where}.base_url must use https (http is allowed for localhost only)`);
  return {
    name: o.name,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    verifyModel: str("verify_model", preset?.verifyModel),
    decisionModel: str("decision_model", preset?.decisionModel),
    fallbackModels: o.fallback_models === undefined ? (o.model === undefined ? preset?.fallbackModels : undefined) : strList(o, "fallback_models", where, []),
    tier: o.tier === undefined ? (o.model === undefined ? preset?.tier : undefined) : oneOf(o, "tier", where, "standard", ["strong", "standard", "light"] as const),
    paid: o.paid === undefined ? preset?.paid : bool(o, "paid", where, false),
    inputPrice: o.input_price === undefined ? preset?.inputPrice : num(o, "input_price", where, 0, 0, 10_000),
    outputPrice: o.output_price === undefined ? preset?.outputPrice : num(o, "output_price", where, 0, 0, 10_000),
    apiKeyEnv: str("api_key_env", preset?.apiKeyEnv ?? "") ?? "",
    rpm: num(o, "rpm", where, preset?.rpm ?? 10, 1, 100_000),
    tpm: num(o, "tpm", where, preset?.tpm ?? 30_000, 1_000, 1e9),
    maxInputTokens: num(o, "max_input_tokens", where, preset?.maxInputTokens ?? 16_000, 1_000, 2_000_000),
    maxOutputTokens: num(o, "max_output_tokens", where, preset?.maxOutputTokens ?? 2_000, 200, 100_000),
    structured: oneOf(o, "structured", where, preset?.structured ?? "json_object", ["json_schema", "json_object", "none"] as const),
    reasoningEffort: o.reasoning_effort === undefined ? preset?.reasoningEffort : oneOf(o, "reasoning_effort", where, "medium", ["low", "medium", "high"] as const),
    timeoutSeconds: num(o, "timeout_seconds", where, preset?.timeoutSeconds ?? 120, 5, 900),
  };
}

/** Parses and validates `.micronit.yml`. Unknown keys are errors so typos do not silently do nothing. */
export function parseConfig(text: string | undefined): Config {
  const cfg = defaultConfig();
  if (!text || !text.trim()) return cfg;
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 20 });
  } catch (e) {
    throw new ConfigError(`invalid YAML: ${(e as Error).message.split("\n")[0]}`);
  }
  const root = obj(doc, ".micronit.yml");
  unknownKeys(root, ["instructions", "paths", "review", "providers", "limits", "decision", "budget", "static", "context", "approve"], "");

  if (root.instructions !== undefined) {
    if (typeof root.instructions !== "string") throw new ConfigError("instructions must be a string");
    cfg.instructions = root.instructions.slice(0, 8000);
  }

  const paths = obj(root.paths, "paths");
  unknownKeys(paths, ["ignore", "ignore_defaults"], "paths");
  const extra = strList(paths, "ignore", "paths", []);
  cfg.ignore = bool(paths, "ignore_defaults", "paths", true) ? [...DEFAULT_IGNORE, ...extra] : extra;

  const review = obj(root.review, "review");
  unknownKeys(review, ["min_severity", "min_confidence", "max_comments", "max_lookup_rounds", "detect_chunk_tokens", "detect_passes", "detect_mode", "detect_pass_models", "detect_pass_context", "categories", "suggestions", "summary", "diagram", "resolve_outdated", "skip_drafts", "skip_authors"], "review");
  cfg.minSeverity = oneOf(review, "min_severity", "review", cfg.minSeverity, SEVERITIES);
  cfg.minConfidence = num(review, "min_confidence", "review", cfg.minConfidence, 0, 1);
  cfg.maxComments = num(review, "max_comments", "review", cfg.maxComments, 0, 50);
  cfg.maxLookupRounds = num(review, "max_lookup_rounds", "review", cfg.maxLookupRounds, 0, 5);
  cfg.detectPasses = Math.round(num(review, "detect_passes", "review", cfg.detectPasses, 1, 3));
  cfg.detectMode = oneOf(review, "detect_mode", "review", cfg.detectMode, DETECT_MODES);
  cfg.detectPassModels = oneOf(review, "detect_pass_models", "review", cfg.detectPassModels, ["same", "different"] as const);
  cfg.detectPassContext = oneOf(review, "detect_pass_context", "review", cfg.detectPassContext, ["all", "mixed"] as const);
  cfg.detectChunkTokens = num(review, "detect_chunk_tokens", "review", cfg.detectChunkTokens, 2_000, 500_000);
  const cats = strList(review, "categories", "review", cfg.categories);
  for (const c of cats) if (!(CATEGORIES as readonly string[]).includes(c)) throw new ConfigError(`review.categories: unknown category "${c}"`);
  cfg.categories = cats as Category[];
  cfg.suggestions = bool(review, "suggestions", "review", cfg.suggestions);
  cfg.summary = bool(review, "summary", "review", cfg.summary);
  cfg.diagram = bool(review, "diagram", "review", cfg.diagram);
  cfg.resolveOutdated = bool(review, "resolve_outdated", "review", cfg.resolveOutdated);
  cfg.skipDrafts = bool(review, "skip_drafts", "review", cfg.skipDrafts);
  cfg.skipAuthors = strList(review, "skip_authors", "review", cfg.skipAuthors);

  const approve = obj(root.approve, "approve");
  unknownKeys(approve, ["mode", "max_changed_lines", "max_risk", "never", "allow_unreviewed"], "approve");
  cfg.approve = {
    mode: oneOf(approve, "mode", "approve", cfg.approve.mode, ["off", "safe"] as const),
    maxChangedLines: Math.round(num(approve, "max_changed_lines", "approve", cfg.approve.maxChangedLines, 1, 5_000)),
    maxRisk: num(approve, "max_risk", "approve", cfg.approve.maxRisk, 0, 1),
    never: strList(approve, "never", "approve", cfg.approve.never),
    allowUnreviewed: strList(approve, "allow_unreviewed", "approve", cfg.approve.allowUnreviewed),
  };

  if (root.providers !== undefined) {
    if (!Array.isArray(root.providers)) throw new ConfigError("providers must be a list");
    cfg.providers = root.providers.map(parseProvider);
  }

  const limits = obj(root.limits, "limits");
  unknownKeys(limits, ["max_input_tokens_per_run", "max_output_tokens_per_run", "max_calls_per_run", "max_tokens_per_pr", "max_files", "max_candidates", "max_wait_seconds"], "limits");
  const L = cfg.limits;
  L.maxInputTokensPerRun = num(limits, "max_input_tokens_per_run", "limits", L.maxInputTokensPerRun, 1_000, 1e8);
  L.maxOutputTokensPerRun = num(limits, "max_output_tokens_per_run", "limits", L.maxOutputTokensPerRun, 500, 1e7);
  L.maxCallsPerRun = num(limits, "max_calls_per_run", "limits", L.maxCallsPerRun, 1, 1000);
  L.maxTokensPerPr = num(limits, "max_tokens_per_pr", "limits", L.maxTokensPerPr, 1_000, 1e10);
  L.maxFiles = num(limits, "max_files", "limits", L.maxFiles, 1, 1000);
  L.maxCandidates = num(limits, "max_candidates", "limits", L.maxCandidates, 1, 100);
  L.maxWaitSeconds = num(limits, "max_wait_seconds", "limits", L.maxWaitSeconds, 0, 3600);

  const dec = obj(root.decision, "decision");
  unknownKeys(dec, ["enabled", "gate", "accept", "triage", "skip_below"], "decision");
  cfg.decision.enabled = bool(dec, "enabled", "decision", true);
  cfg.decision.gate = num(dec, "gate", "decision", cfg.decision.gate, 0, 0.9);
  cfg.decision.skipBelow = num(dec, "skip_below", "decision", 0, 0, 0.5);
  cfg.decision.triage = bool(dec, "triage", "decision", true);
  cfg.decision.accept = num(dec, "accept", "decision", cfg.decision.accept, 0.5, 0.99);

  const bud = obj(root.budget, "budget");
  unknownKeys(bud, ["profile", "max_usd_per_review", "max_usd_per_pr"], "budget");
  cfg.budget.profile = oneOf(bud, "profile", "budget", "free", ["free", "budget", "quality"] as const);
  cfg.budget.maxUsdPerReview = num(bud, "max_usd_per_review", "budget", 0, 0, 100);
  cfg.budget.maxUsdPerPr = num(bud, "max_usd_per_pr", "budget", cfg.budget.maxUsdPerReview * 4, 0, 1000);
  if (cfg.budget.profile !== "free" && cfg.budget.maxUsdPerReview <= 0) throw new ConfigError(`budget.profile "${cfg.budget.profile}" needs budget.max_usd_per_review`);

  const st = obj(root.static, "static");
  unknownKeys(st, ["enabled", "disable_rules"], "static");
  cfg.static.enabled = bool(st, "enabled", "static", true);
  cfg.static.disableRules = strList(st, "disable_rules", "static", []);

  const ctx = obj(root.context, "context");
  unknownKeys(ctx, ["enabled", "max_tokens"], "context");
  cfg.context.enabled = bool(ctx, "enabled", "context", true);
  cfg.context.maxTokens = num(ctx, "max_tokens", "context", cfg.context.maxTokens, 0, 500_000);

  return cfg;
}

/**
 * The providers to try, in order. With no `providers` list in the config, every
 * preset whose key is present in the environment is used; Ollama joins only
 * when OLLAMA_HOST or MICRONIT_OLLAMA is set, since a keyless preset is otherwise
 * indistinguishable from "configured".
 */
/**
 * A fallback model gets less time to answer. Measured: overloaded free models
 * did not answer in 60 seconds, and models that worked answered in less than 10.
 */
const FALLBACK_TIMEOUT_SECONDS = 30;

export function resolveProviders(cfg: Config, env: NodeJS.ProcessEnv): ProviderConfig[] {
  let chosen: ProviderConfig[];
  if (cfg.providers.length > 0) chosen = cfg.providers.filter((p) => !p.apiKeyEnv || env[p.apiKeyEnv]);
  else {
    chosen = [];
    for (const p of Object.values(PROVIDER_PRESETS)) {
      if (p.apiKeyEnv ? env[p.apiKeyEnv] : env.MICRONIT_OLLAMA || env.OLLAMA_HOST) {
        const copy = { ...p };
        const effort = env.MICRONIT_REASONING_EFFORT;
        if (effort === "low" || effort === "medium" || effort === "high") copy.reasoningEffort = effort;
        const model = env[`MICRONIT_${p.name.toUpperCase().replace(/-/g, "_")}_MODEL`];
        if (model) {
          copy.model = model;
          // An explicit model choice is a choice of that model, not of the preset's chain.
          copy.fallbackModels = undefined;
        }
        chosen.push(copy);
      }
    }
  }
  // A paid model needs a profile that permits spending, a cap, and prices to count the cost with.
  const spend = cfg.budget.profile !== "free" && cfg.budget.maxUsdPerReview > 0;
  chosen = chosen.filter((p) => !p.paid || (spend && p.inputPrice !== undefined && p.outputPrice !== undefined));
  // Each fallback model becomes its own entry with its own rate-limit state.
  // The first model of each provider is its strongest, so all of those come first.
  const out: ProviderConfig[] = chosen.map((p) => ({ ...p, fallbackModels: undefined }));
  for (const p of chosen) {
    for (const raw of p.fallbackModels ?? []) {
      const m = typeof raw === "string" ? { model: raw } : raw;
      if (m.model === p.model) continue;
      out.push({
        ...p,
        name: `${p.name}:${m.model}`,
        model: m.model,
        tier: m.tier ?? "standard",
        inputPrice: m.inputPrice ?? p.inputPrice,
        outputPrice: m.outputPrice ?? p.outputPrice,
        fallbackModels: undefined,
        timeoutSeconds: Math.min(p.timeoutSeconds ?? 120, Math.max(FALLBACK_TIMEOUT_SECONDS, (p.timeoutSeconds ?? 120) / 2)),
      });
    }
  }
  return out;
}

/** Gemini's Decisions API. Free tier at the time of writing: 200 requests and 50,000 tokens per minute. */
export const DECISION_PRESET = {
  url: "https://generativelanguage.googleapis.com/v1beta/decisions",
  model: "gemini-decision-1",
  apiKeyEnv: "GEMINI_API_KEY",
  rpm: 150,
  tpm: 45_000,
  maxInputTokens: 40_000,
};

/** The decision model to use, if it is enabled and its key is present. */
export function resolveDecision(cfg: Config, env: NodeJS.ProcessEnv): typeof DECISION_PRESET | undefined {
  return cfg.decision.enabled && env[DECISION_PRESET.apiKeyEnv] ? DECISION_PRESET : undefined;
}

/** Glob match supporting `**`, `*` and `?`. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function makeIgnore(globs: string[]): (path: string) => boolean {
  const res = globs.map(globToRegExp);
  return (path) => res.some((r) => r.test(path));
}
