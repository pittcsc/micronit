import type { ProviderConfig } from "./config.ts";
import { estimateTokens } from "./diff.ts";
import type { ChatMessage, Usage } from "./types.ts";

export class BudgetExceeded extends Error {}
export class NoProviderAvailable extends Error {}

export interface ChatRequest {
  messages: ChatMessage[];
  /** JSON schema for the reply; used natively where the provider supports it. */
  schema?: { name: string; schema: object };
  /** "decide" marks simple classification or summarising steps that a cheaper model can do. */
  stage: "detect" | "verify" | "decide";
  maxOutputTokens?: number;
  /** A model to keep away from if another of the same tier can answer: used so that a finding is not checked by the model that made it. */
  avoid?: string;
  /** Set by the router after it has retried a cut-off reply once. */
  retriedTruncation?: boolean;
  /** Set on the retry after a provider rejected its own structured output. */
  plain?: boolean;
}

export interface ChatResponse {
  text: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** The cost the provider reported for this request, when it reports one. */
  costUsd?: number;
}

export interface Budget {
  maxInputTokens: number;
  maxOutputTokens: number;
  maxCalls: number;
  /** Total seconds the run may spend sleeping on rate limits. */
  maxWaitSeconds: number;
  /** Most US dollars the run may spend on paid models. Absent or 0: no paid call is made. */
  maxUsd?: number;
  /** "quality" sends requests to paid models first; otherwise they come after every free model. */
  paidFirst?: boolean;
}

type FetchFn = typeof fetch;

/** A classifier endpoint that answers closed questions with a probability and no generated text. */
export interface DecisionConfig {
  url: string;
  model: string;
  apiKeyEnv: string;
  rpm: number;
  tpm: number;
  maxInputTokens: number;
}

export interface RouterDeps {
  decision?: DecisionConfig;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

interface ProviderState {
  cfg: ProviderConfig;
  key: string;
  /** Timestamps and token counts of requests in the last minute. */
  window: { at: number; tokens: number }[];
  /** Do not use before this time (server said 429). */
  blockedUntil: number;
  /** Set after an auth failure or repeated errors; the provider is skipped for the rest of the run. */
  dead: boolean;
  failures: number;
}

const DETECT_PATIENCE_MS = 20_000;
/** How long a failure of one model counts against the other models of the same service. */
const HOST_TROUBLE_MS = 120_000;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Which tier each stage wants first (lower is better).
 * Detection finds the defects, so it gets the strongest model. Verification
 * keeps strong quota for detection unless quality comes first. Summaries and
 * yes/no steps go to the lightest model that is available.
 */
function rank(stage: ChatRequest["stage"], tier: ProviderConfig["tier"], quality: boolean): number {
  const t = tier ?? "standard";
  const table = stage === "detect" ? { strong: 0, standard: 1, light: 2 } : stage === "verify" ? (quality ? { strong: 0, standard: 1, light: 2 } : { standard: 0, strong: 1, light: 2 }) : { light: 0, standard: 1, strong: 2 };
  return table[t];
}

/** US dollars for a request, from the provider's prices for 1,000,000 tokens. */
function price(cfg: ProviderConfig, inputTokens: number, outputTokens: number): number {
  return (inputTokens * (cfg.inputPrice ?? 0) + outputTokens * (cfg.outputPrice ?? 0)) / 1_000_000;
}

const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Sends chat requests to the first usable provider in the chain.
 *
 * Each provider has a client-side sliding-window limiter (requests and tokens
 * per minute). A provider that is throttled, over its window, or failing is
 * skipped in favour of the next one; if every provider is merely waiting, the
 * router sleeps until the earliest is free, within the run's wait allowance.
 * A run-wide budget caps input tokens, output tokens and call count no matter
 * which providers serve them.
 */
export class Router {
  readonly usage: Usage = { inputTokens: 0, outputTokens: 0, calls: 0 };
  readonly perProvider = new Map<string, Usage>();
  /** US dollars spent on paid models in this run, counted from the tokens each reply reported. */
  costUsd = 0;
  private states: ProviderState[];
  private waitedMs = 0;
  /** When each service last failed with an overload, a network error or a timeout. A success clears it. */
  private hostTrouble = new Map<string, number>();
  private decision?: DecisionConfig;
  private decisionKey = "";
  private decisionFailures = 0;
  private decisionBlockedUntil = 0;
  private decisionWindow: { at: number; tokens: number }[] = [];
  private fetch: FetchFn;
  private sleep: (ms: number) => Promise<void>;
  private now: () => number;
  private log: (msg: string) => void;

  private budget: Budget;

  constructor(providers: ProviderConfig[], budget: Budget, env: NodeJS.ProcessEnv, deps: RouterDeps = {}) {
    this.budget = budget;
    this.states = providers.map((cfg) => ({
      cfg,
      key: cfg.apiKeyEnv ? (env[cfg.apiKeyEnv] ?? "") : "",
      window: [],
      blockedUntil: 0,
      dead: false,
      failures: 0,
    }));
    if (deps.decision && env[deps.decision.apiKeyEnv]) {
      this.decision = deps.decision;
      this.decisionKey = env[deps.decision.apiKeyEnv] ?? "";
    }
    this.fetch = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  get hasDecisionModel(): boolean {
    return !!this.decision && this.decisionFailures < 5;
  }

  /**
   * Probability (0..1) that the answer to a yes/no question about `input` is
   * yes, from a decision model. Such a model emits no text, so a call costs
   * input tokens only and a fraction of a generative call.
   *
   * Returns undefined when no decision model is configured, the budget or its
   * rate limit is used up, or the call fails: callers must have a generative
   * path to fall back to, and a missing answer is never treated as a "no".
   */
  async decide(input: string, instructions: string): Promise<number | undefined> {
    return (await this.decideAll(input, { q: instructions }))?.q;
  }

  /** Several yes/no questions about one input, in one request: the input is sent and counted once. */
  async decideAll<K extends string>(input: string, questions: Record<K, string>): Promise<Record<K, number> | undefined> {
    const keys = Object.keys(questions) as K[];
    const instructions = keys.map((k) => questions[k]).join("\n");
    const d = this.decision;
    // After a failure the model is left alone for 4s, 8s, 16s, 32s; five failures in a row end its use.
    if (!d || this.decisionFailures >= 5 || this.now() < this.decisionBlockedUntil) return undefined;
    const tokens = estimateTokens(input) + estimateTokens(instructions);
    if (tokens > d.maxInputTokens) return undefined;
    if (this.usage.calls >= this.budget.maxCalls || this.usage.inputTokens + tokens > this.budget.maxInputTokens) return undefined;
    const now = this.now();
    this.decisionWindow = this.decisionWindow.filter((w) => now - w.at < 60_000);
    const used = this.decisionWindow.reduce((n, w) => n + w.tokens, 0);
    if (this.decisionWindow.length >= d.rpm || (used > 0 && used + tokens > d.tpm)) return undefined;
    this.decisionWindow.push({ at: now, tokens });
    this.usage.calls++;
    try {
      const res = await this.fetch(d.url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.decisionKey, "user-agent": "micronit-review" },
        body: JSON.stringify({ model: d.model, input, questions: Object.fromEntries(keys.map((k) => [k, { type: "noul", instructions: questions[k] }])) }),
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { answers?: Record<string, { noul?: unknown } | undefined>; usage?: { total_input_tokens?: number } };
      const out = {} as Record<K, number>;
      for (const k of keys) {
        const p = json.answers?.[k]?.noul;
        if (typeof p !== "number" || !(p >= 0 && p <= 1)) throw new Error("malformed answer");
        out[k] = p;
      }
      this.decisionFailures = 0;
      this.record(`${d.model}`, json.usage?.total_input_tokens ?? tokens, 0);
      return out;
    } catch (e) {
      this.decisionFailures++;
      this.decisionBlockedUntil = this.now() + 2_000 * 2 ** this.decisionFailures;
      this.log(`decision model failed: ${redact((e as Error).message, this.decisionKey).slice(0, 120)}`);
      return undefined;
    }
  }

  get providerNames(): string[] {
    return this.states.map((s) => s.cfg.name);
  }

  /** Largest prompt any live provider accepts; callers size their chunks to this. */
  get maxInputTokens(): number {
    const live = this.states.filter((s) => !s.dead);
    return live.length ? Math.max(...live.map((s) => s.cfg.maxInputTokens)) : 0;
  }

  remainingInputTokens(): number {
    return Math.max(0, this.budget.maxInputTokens - this.usage.inputTokens);
  }

  /** Indices of the providers in the order this request should try them. */
  private order(req: ChatRequest): number[] {
    const key = (i: number): number => {
      const c = this.states[i]!.cfg;
      const paid = c.paid ? (this.budget.paidFirst ? -1 : 1) : 0;
      // An overloaded service is usually overloaded for all its models, and each try can cost a
      // full timeout. So a service that just failed goes after the services that did not.
      const troubled = this.now() - (this.hostTrouble.get(hostOf(c.baseUrl)) ?? -Infinity) < HOST_TROUBLE_MS ? 1 : 0;
      // Free before paid (or the reverse), then a healthy service, then the tier this stage wants, then a model other than the one to avoid.
      return paid * 100 + troubled * 30 + rank(req.stage, c.tier, !!this.budget.paidFirst) * 10 + (req.avoid && c.model === req.avoid ? 1 : 0);
    };
    return this.states.map((_, i) => i).sort((a, b) => key(a) - key(b) || a - b);
  }

  /** A paid model is used only if the worst-case cost of the request still fits under the cap. */
  private affordable(s: ProviderState, req: ChatRequest, promptTokens: number): boolean {
    if (!s.cfg.paid) return true;
    const cap = this.budget.maxUsd ?? 0;
    // A cut-off reply is retried once with double the room, so allow for that.
    const worst = price(s.cfg, promptTokens, (req.maxOutputTokens ?? s.cfg.maxOutputTokens) * 2);
    return cap > 0 && this.costUsd + worst <= cap;
  }

  /** Milliseconds until this provider may take a request of `tokens`, or Infinity if it never can. */
  private waitFor(s: ProviderState, tokens: number): number {
    if (s.dead || tokens > s.cfg.maxInputTokens) return Infinity;
    const now = this.now();
    s.window = s.window.filter((w) => now - w.at < 60_000);
    let wait = Math.max(0, s.blockedUntil - now);
    if (s.window.length >= s.cfg.rpm) wait = Math.max(wait, s.window[0]!.at + 60_000 - now);
    // A single request larger than the per-minute allowance can still go when the window is empty.
    const used = s.window.reduce((n, w) => n + w.tokens, 0);
    if (used > 0 && used + tokens > s.cfg.tpm) {
      let free = used + tokens - s.cfg.tpm;
      for (const w of s.window) {
        free -= w.tokens;
        if (free <= 0) {
          wait = Math.max(wait, w.at + 60_000 - now);
          break;
        }
      }
    }
    return wait;
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const promptTokens = estimateTokens(req.messages.map((m) => m.content).join("\n"));
    let lastError = "no provider configured";

    for (;;) {
      if (this.usage.calls >= this.budget.maxCalls) throw new BudgetExceeded(`call budget reached (${this.budget.maxCalls})`);
      if (this.usage.inputTokens + promptTokens > this.budget.maxInputTokens)
        throw new BudgetExceeded(`input token budget reached (${this.budget.maxInputTokens})`);
      if (this.usage.outputTokens >= this.budget.maxOutputTokens)
        throw new BudgetExceeded(`output token budget reached (${this.budget.maxOutputTokens})`);

      const order = this.order(req);
      const waits = this.states.map((s) => (this.affordable(s, req, promptTokens) ? this.waitFor(s, promptTokens) : Infinity));
      let ready = order.find((i) => waits[i] === 0) ?? -1;
      // Detection is worth a short wait for a better model that is only throttled.
      if (ready !== -1 && req.stage === "detect") {
        const better = order.slice(0, order.indexOf(ready)).filter((i) => rank(req.stage, this.states[i]!.cfg.tier, false) < rank(req.stage, this.states[ready]!.cfg.tier, false));
        const soon = Math.min(Infinity, ...better.map((i) => waits[i]!));
        if (soon <= DETECT_PATIENCE_MS && this.waitedMs + soon <= this.budget.maxWaitSeconds * 1000) ready = -1;
      }
      if (ready === -1) {
        const soonest = Math.min(...waits);
        if (!Number.isFinite(soonest)) throw new NoProviderAvailable(`no provider can take this request: ${lastError}`);
        if (this.waitedMs + soonest > this.budget.maxWaitSeconds * 1000)
          throw new NoProviderAvailable(`rate limited beyond the ${this.budget.maxWaitSeconds}s wait allowance: ${lastError}`);
        this.log(`all providers throttled; waiting ${Math.ceil(soonest / 1000)}s`);
        this.waitedMs += soonest;
        await this.sleep(soonest + 50);
        continue;
      }

      const s = this.states[ready]!;
      s.window.push({ at: this.now(), tokens: promptTokens });
      this.usage.calls++;
      const sentAt = this.now();
      try {
        const res = await this.send(s, req);
        this.log(`${req.stage} via ${s.cfg.name}: ${((this.now() - sentAt) / 1000).toFixed(1)}s, ${res.inputTokens || promptTokens} in / ${res.outputTokens} out`);
        s.failures = 0;
        this.hostTrouble.delete(hostOf(s.cfg.baseUrl));
        this.record(s.cfg.name, res.inputTokens || promptTokens, res.outputTokens);
        // The larger of the provider's figure and our own count, so the cap errs on the safe side.
        if (s.cfg.paid) this.costUsd += Math.max(res.costUsd ?? 0, price(s.cfg, res.inputTokens || promptTokens, res.outputTokens));
        return res;
      } catch (e) {
        const err = e as ProviderError;
        lastError = `${s.cfg.name}: ${err.message}`;
        this.log(`provider ${s.cfg.name} failed after ${((this.now() - sentAt) / 1000).toFixed(1)}s: ${err.message.split("\n")[0]!.slice(0, 160)}`);
        // The request was sent, so count its prompt against the budget even though it failed.
        this.record(s.cfg.name, err.kind === "rate" ? 0 : promptTokens, 0);
        // A failed paid request can still be billed for its prompt; count it so the cap stays safe.
        // A reply that was generated and then lost (cut off, empty, malformed) is billed in full.
        if (s.cfg.paid && err.kind !== "rate" && err.kind !== "auth")
          this.costUsd += price(s.cfg, promptTokens, err.kind === "fatal" || err.kind === "format" ? 0 : Math.min(req.maxOutputTokens ?? s.cfg.maxOutputTokens, s.cfg.maxOutputTokens * 2));
        if (err.kind === "format" && !req.plain) {
          // The provider's own JSON mode refused the reply. Ask again without it:
          // the prompt already asks for JSON and the caller validates it.
          s.failures = 0;
          req = { ...req, plain: true };
          continue;
        }
        if (err.kind === "truncated" && !req.retriedTruncation) {
          // A reasoning model spent its whole allowance thinking. One retry with
          // double the room; this is not a provider fault, so it is not counted as one.
          s.failures = 0;
          req = { ...req, retriedTruncation: true, maxOutputTokens: Math.min((req.maxOutputTokens ?? s.cfg.maxOutputTokens) * 2, s.cfg.maxOutputTokens * 2) };
          continue;
        }
        if (err.kind === "transient") this.hostTrouble.set(hostOf(s.cfg.baseUrl), this.now());
        if (err.kind === "auth") s.dead = true;
        // A wait longer than a run can last means the quota is gone for today: stop using this provider.
        else if (err.kind === "rate" && (err.retryAfterMs ?? 0) > Math.max(300_000, this.budget.maxWaitSeconds * 1000 - this.waitedMs)) s.dead = true;
        else if (err.kind === "rate") s.blockedUntil = this.now() + Math.min(err.retryAfterMs ?? 20_000, 90_000);
        // A reply that did not arrive in time costs the whole timeout, so when another
        // provider can take over, one timeout is enough to stop using this one.
        else if (/timeout/i.test(err.message) && this.states.some((o) => o !== s && !o.dead)) s.dead = true;
        else if (err.kind === "fatal" ? ++s.failures >= 2 : ++s.failures >= 5) s.dead = true;
        // Overload and network errors clear up on their own; back off 3s, 6s, 12s, 24s.
        else s.blockedUntil = this.now() + (err.kind === "fatal" ? 2_000 : 1_500 * 2 ** s.failures);
      }
    }
  }

  private record(name: string, input: number, output: number): void {
    this.usage.inputTokens += input;
    this.usage.outputTokens += output;
    const u = this.perProvider.get(name) ?? { inputTokens: 0, outputTokens: 0, calls: 0 };
    u.inputTokens += input;
    u.outputTokens += output;
    u.calls++;
    this.perProvider.set(name, u);
  }

  private async send(s: ProviderState, req: ChatRequest): Promise<ChatResponse> {
    const { cfg } = s;
    const model = (req.stage === "verify" && cfg.verifyModel) || (req.stage === "decide" && cfg.decisionModel) || cfg.model;
    const body: Record<string, unknown> = {
      model,
      messages: req.messages,
      temperature: 0.1,
      max_tokens: req.retriedTruncation ? (req.maxOutputTokens ?? cfg.maxOutputTokens) : Math.min(req.maxOutputTokens ?? cfg.maxOutputTokens, cfg.maxOutputTokens),
    };
    if (cfg.reasoningEffort) body.reasoning_effort = cfg.reasoningEffort;
    if (req.plain) {
      // No response_format on this attempt.
    } else if (req.schema && cfg.structured === "json_schema")
      body.response_format = { type: "json_schema", json_schema: { name: req.schema.name, strict: true, schema: req.schema.schema } };
    else if (req.schema && cfg.structured === "json_object") body.response_format = { type: "json_object" };

    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "micronit-review" };
    if (s.key) headers.authorization = `Bearer ${s.key}`;

    let res: Response;
    try {
      res = await this.fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout((cfg.timeoutSeconds ?? 120) * 1000),
        // A redirect could carry the key to another host.
        redirect: "error",
      });
    } catch (e) {
      throw new ProviderError("transient", `network error: ${(e as Error).message}`);
    }

    if (res.status === 429) {
      // Some providers put the wait and the exhausted quota in the body, not in a header.
      const body = await res.text().catch(() => "");
      const wait = retryAfterMs(res.headers) ?? retryDelayFromBody(body);
      // The stated wait decides. The words alone decide only when no wait is given.
      const daily = wait === undefined ? /per day|daily|PerDay/i.test(body) : wait > 300_000;
      const quota = /"quotaId"\s*:\s*"([\w-]{1,80})"/.exec(body)?.[1];
      throw new ProviderError("rate", `${daily ? "daily quota exhausted" : "rate limited"} (429${quota ? ` ${quota}` : ""})`, daily ? Math.max(wait ?? 0, 3_600_000) : wait);
    }
    if (res.status === 401 || res.status === 403) throw new ProviderError("auth", `authentication rejected (${res.status})`);
    const text = await res.text();
    if (!res.ok) {
      // Error bodies can echo the request; keep a short, key-free excerpt.
      if (res.status === 400 && /validate JSON|generate JSON|json_validate_failed|called a tool/i.test(text)) throw new ProviderError("format", `structured output rejected (400): ${redact(text, s.key).slice(0, 120)}`);
      throw new ProviderError(res.status >= 500 ? "transient" : "fatal", `HTTP ${res.status}: ${redact(text, s.key).slice(0, 200)}`);
    }

    let json: {
      choices?: { message?: { content?: string | null }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    try {
      json = JSON.parse(text);
    } catch {
      throw new ProviderError("transient", "response was not JSON");
    }
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      const cutOff = json.choices?.[0]?.finish_reason === "length";
      throw new ProviderError(cutOff ? "truncated" : "transient", cutOff ? "reply cut off before any answer (output limit reached while reasoning)" : "empty completion");
    }
    return {
      text: content,
      provider: cfg.name,
      model,
      inputTokens: json.usage?.prompt_tokens ?? 0,
      // completion_tokens includes reasoning tokens on these APIs.
      outputTokens: json.usage?.completion_tokens ?? estimateTokens(content),
      costUsd: typeof json.usage?.cost === "number" && json.usage.cost >= 0 ? json.usage.cost : undefined,
    };
  }
}

class ProviderError extends Error {
  readonly kind: "rate" | "auth" | "transient" | "fatal" | "truncated" | "format";
  readonly retryAfterMs?: number;

  constructor(kind: "rate" | "auth" | "transient" | "fatal" | "truncated" | "format", message: string, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMs(h: Headers): number | undefined {
  const raw = h.get("retry-after");
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** Reads "retryDelay": "37s" or "Please retry in 10h24m23.7s" from an error body. */
export function retryDelayFromBody(body: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"([\d.]+)s"/.exec(body);
  if (m) return Number(m[1]) * 1000;
  const p = /retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(body);
  if (!p || (!p[1] && !p[2] && !p[3])) return undefined;
  return (Number(p[1] ?? 0) * 3600 + Number(p[2] ?? 0) * 60 + Number(p[3] ?? 0)) * 1000;
}

export function redact(text: string, ...secrets: string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 6) out = out.split(s).join("[redacted]");
  return out;
}

/**
 * Pulls the first JSON object out of a model reply. Models wrap JSON in code
 * fences or add a sentence before it even when told not to.
 */
export function extractJson(text: string): unknown {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  try {
    return JSON.parse(cleaned);
  } catch {
    /* fall through to scanning */
  }
  for (let start = cleaned.indexOf("{"); start !== -1; start = cleaned.indexOf("{", start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}
