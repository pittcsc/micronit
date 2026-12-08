import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetExceeded, NoProviderAvailable, Router, extractJson, redact, retryDelayFromBody } from "../src/llm.ts";
import { fakeFetch, provider } from "./helpers.ts";

const budget = { maxInputTokens: 100_000, maxOutputTokens: 10_000, maxCalls: 10, maxWaitSeconds: 60 };
const env = { P1_KEY: "key-one-secret", P2_KEY: "key-two-secret" };
const req = { messages: [{ role: "user" as const, content: "hello" }], stage: "detect" as const };
const p2 = provider({ name: "p2", baseUrl: "https://p2.example/v1", apiKeyEnv: "P2_KEY" });

/** Virtual clock: sleeping advances time instantly. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), elapsed: () => t - 1_000_000, advance: (ms: number) => void (t += ms) };
}

test("uses the first provider and sends its key only to its own host", async () => {
  const f = fakeFetch(() => ({ content: "ok" }));
  const r = new Router([provider(), p2], budget, env, { fetch: f.fetch });
  const res = await r.chat(req);
  assert.equal(res.provider, "p1");
  assert.equal(f.calls[0]!.url, "https://p1.example/v1/chat/completions");
  assert.equal(f.calls[0]!.auth, "Bearer key-one-secret");
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 20, calls: 1 });
});

test("falls back on 429 and keeps the throttled provider benched", async () => {
  const c = clock();
  const f = fakeFetch((call) => (call.url.includes("p1.") ? { status: 429, headers: { "retry-after": "30" } } : { content: "from p2" }));
  const r = new Router([provider(), p2], budget, env, { fetch: f.fetch, ...c });
  assert.equal((await r.chat(req)).provider, "p2");
  assert.equal((await r.chat(req)).provider, "p2");
  assert.equal(f.calls.filter((x) => x.url.includes("p1.")).length, 1);
  assert.equal(c.elapsed(), 0);
});

test("an auth failure removes the provider for the rest of the run", async () => {
  const f = fakeFetch((call) => (call.url.includes("p1.") ? { status: 401 } : { content: "ok" }));
  const r = new Router([provider(), p2], budget, env, { fetch: f.fetch });
  await r.chat(req);
  await r.chat(req);
  assert.equal(f.calls.filter((x) => x.url.includes("p1.")).length, 1);
});

test("with one provider, waits out a 429 and retries", async () => {
  const c = clock();
  const f = fakeFetch((_call, n) => (n === 1 ? { status: 429, headers: { "retry-after": "5" } } : { content: "ok" }));
  const r = new Router([provider()], budget, env, { fetch: f.fetch, ...c });
  assert.equal((await r.chat(req)).text, "ok");
  assert.ok(c.elapsed() >= 5_000 && c.elapsed() < 7_000);
});

test("gives up when the wait would exceed the allowance", async () => {
  const c = clock();
  const f = fakeFetch(() => ({ status: 429, headers: { "retry-after": "90" } }));
  const r = new Router([provider()], { ...budget, maxWaitSeconds: 10 }, env, { fetch: f.fetch, ...c });
  await assert.rejects(r.chat(req), NoProviderAvailable);
  assert.equal(f.calls.length, 1);
});

test("client-side requests-per-minute limit spaces calls out", async () => {
  const c = clock();
  const f = fakeFetch(() => ({ content: "ok" }));
  const r = new Router([provider({ rpm: 2 })], budget, env, { fetch: f.fetch, ...c });
  await r.chat(req);
  await r.chat(req);
  assert.equal(c.elapsed(), 0);
  await r.chat(req);
  assert.ok(c.elapsed() >= 60_000);
});

test("budgets stop the run before a request is sent", async () => {
  const f = fakeFetch(() => ({ content: "ok" }));
  const calls = new Router([provider()], { ...budget, maxCalls: 2 }, env, { fetch: f.fetch });
  await calls.chat(req);
  await calls.chat(req);
  await assert.rejects(calls.chat(req), BudgetExceeded);
  assert.equal(f.calls.length, 2);

  const tokens = new Router([provider()], { ...budget, maxInputTokens: 150 }, env, { fetch: f.fetch });
  await tokens.chat(req);
  await assert.rejects(tokens.chat({ ...req, messages: [{ role: "user", content: "x".repeat(400) }] }), BudgetExceeded);
});

test("a prompt too large for every provider fails instead of being sent", async () => {
  const f = fakeFetch(() => ({ content: "ok" }));
  const r = new Router([provider({ maxInputTokens: 1_000 })], budget, env, { fetch: f.fetch });
  await assert.rejects(r.chat({ ...req, messages: [{ role: "user", content: "x".repeat(20_000) }] }), NoProviderAvailable);
  assert.equal(f.calls.length, 0);
});

test("server overload is retried with backoff; a provider is retired only after repeated failures", async () => {
  const logs: string[] = [];
  const c = clock();
  // Two 503s, then success: a single provider must survive a brief overload.
  const f = fakeFetch((_call, n) => (n <= 2 ? { status: 503 } : { content: "ok" }));
  const r = new Router([provider()], budget, env, { fetch: f.fetch, log: (m) => logs.push(m), ...c });
  assert.equal((await r.chat(req)).text, "ok");
  assert.equal(f.calls.length, 3);
  assert.ok(c.elapsed() >= 9_000);

  // A provider that never recovers is dropped, and the next one takes over.
  const g = fakeFetch((call) => (call.url.includes("p1.") ? { status: 500 } : { content: "ok" }));
  const r2 = new Router([provider(), p2], budget, env, { fetch: g.fetch, log: (m) => logs.push(m), ...clock() });
  for (let i = 0; i < 8; i++) assert.equal((await r2.chat(req)).provider, "p2");
  assert.ok(g.calls.filter((x) => x.url.includes("p1.")).length <= 5);
  assert.ok(!logs.join("\n").includes("key-one-secret"));
  assert.equal(redact("token key-one-secret here", "key-one-secret"), "token [redacted] here");
});

test("requests native JSON mode when the provider supports it", async () => {
  const f = fakeFetch(() => ({ content: "{}" }));
  const schema = { name: "s", schema: { type: "object" } };
  await new Router([provider({ structured: "json_schema" })], budget, env, { fetch: f.fetch }).chat({ ...req, schema });
  await new Router([provider({ structured: "none" })], budget, env, { fetch: f.fetch }).chat({ ...req, schema });
  assert.equal((f.calls[0]!.body.response_format as { type: string }).type, "json_schema");
  assert.equal(f.calls[1]!.body.response_format, undefined);
});

test("extractJson copes with fences, prose and thinking blocks", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a":{"b":"}"}}\n```\nDone.'), { a: { b: "}" } });
  assert.deepEqual(extractJson('<think>{"no":1}</think>{"a":2}'), { a: 2 });
  assert.equal(extractJson("no json here"), undefined);
});

test("a reply cut off while reasoning is retried once with double the output room", async () => {
  const f = fakeFetch((_c, n) => (n === 1 ? { content: "", finish: "length" } : { content: "ok" }));
  const r = new Router([provider({ maxOutputTokens: 1_000 })], budget, env, { fetch: f.fetch });
  assert.equal((await r.chat({ ...req, maxOutputTokens: 600 })).text, "ok");
  assert.deepEqual(f.calls.map((c) => c.body.max_tokens), [600, 1_200]);

  // Cut off again: the provider is now treated as failing rather than retried forever.
  const g = fakeFetch(() => ({ content: "", finish: "length" }));
  const r2 = new Router([provider()], budget, env, { fetch: g.fetch, now: () => 0, sleep: async () => {} });
  await assert.rejects(r2.chat(req));
  assert.ok(g.calls.length <= 4);
});

const DECISION = { url: "https://d.example/decisions", model: "dec-1", apiKeyEnv: "P1_KEY", rpm: 2, tpm: 10_000, maxInputTokens: 5_000 };
function decisionFetch(answer: (n: number) => { status?: number; noul?: unknown }) {
  const calls: { url: string; body: { questions: { q: { type: string; instructions: string } }; input: string }; key: string | null }[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("x-goog-api-key") });
    const a = answer(calls.length);
    return new Response(JSON.stringify({ answers: { q: { type: "noul", noul: a.noul } }, usage: { total_input_tokens: 40 } }), { status: a.status ?? 200 });
  };
  return { fetch: f as typeof fetch, calls };
}

test("decision model returns a probability and counts against the budget", async () => {
  const f = decisionFetch(() => ({ noul: 0.93 }));
  const r = new Router([provider()], budget, env, { fetch: f.fetch, decision: DECISION });
  assert.equal(r.hasDecisionModel, true);
  assert.equal(await r.decide("some code", "Is it broken?"), 0.93);
  assert.deepEqual([f.calls[0]!.url, f.calls[0]!.key, f.calls[0]!.body.questions.q.type], ["https://d.example/decisions", "key-one-secret", "noul"]);
  assert.deepEqual(r.usage, { inputTokens: 40, outputTokens: 0, calls: 1 });
});

test("a decision that cannot be had is undefined, never a guess", async () => {
  // No decision model configured, or its key is missing.
  assert.equal(await new Router([provider()], budget, env, {}).decide("x", "q"), undefined);
  assert.equal(await new Router([provider()], budget, {}, { decision: DECISION }).decide("x", "q"), undefined);
  // Malformed answers and errors; after two failures it is no longer asked.
  const bad = decisionFetch((n) => (n === 1 ? { noul: "yes" } : { status: 500 }));
  const c = clock();
  const r = new Router([provider()], budget, env, { fetch: bad.fetch, decision: DECISION, ...c });
  // A failure is followed by a pause; five failures in a row end its use.
  for (let i = 0; i < 5; i++) {
    assert.equal(await r.decide("x", "q"), undefined);
    assert.equal(await r.decide("x", "q"), undefined);
    assert.equal(bad.calls.length, i + 1);
    c.advance(120_000);
  }
  assert.equal(await r.decide("x", "q"), undefined);
  assert.equal(bad.calls.length, 5);
  assert.equal(r.hasDecisionModel, false);
  // Over its own rate limit, over its input size, or over the run budget: no call is made.
  const ok = decisionFetch(() => ({ noul: 0.5 }));
  const limited = new Router([provider()], budget, env, { fetch: ok.fetch, decision: DECISION, now: () => 1 });
  await limited.decide("x", "q");
  await limited.decide("x", "q");
  assert.equal(await limited.decide("x", "q"), undefined);
  assert.equal(await limited.decide("x".repeat(40_000), "q"), undefined);
  assert.equal(ok.calls.length, 2);
  const broke = new Router([provider()], { ...budget, maxCalls: 0 }, env, { fetch: ok.fetch, decision: DECISION });
  assert.equal(await broke.decide("x", "q"), undefined);
});

test("an exhausted daily quota retires the model at once and the next in the chain takes over", async () => {
  const c = clock();
  const body = JSON.stringify({ error: { message: "Quota exceeded ... Generate content requests per day limit exceeded on Free Tier.\nPlease retry in 10h24m23.7s.", details: [{ retryDelay: "37463s" }] } });
  let p1 = 0;
  const f = (async (url: string | URL | Request) => {
    if (String(url).includes("p1.")) {
      p1++;
      return new Response(body, { status: 429 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  }) as typeof fetch;
  const r = new Router([provider(), p2], budget, env, { fetch: f, ...c });
  for (let i = 0; i < 3; i++) assert.equal((await r.chat(req)).provider, "p2");
  assert.equal(p1, 1);
  assert.equal(c.elapsed(), 0);
  // Alone, it fails fast instead of sleeping through the wait allowance.
  const solo = new Router([provider()], budget, env, { fetch: f, ...clock() });
  await assert.rejects(solo.chat(req), NoProviderAvailable);

  assert.equal(retryDelayFromBody('"retryDelay": "37s"'), 37_000);
  assert.equal(retryDelayFromBody("Please retry in 1h2m3s."), 3_723_000);
  assert.equal(retryDelayFromBody("no hint"), undefined);
});

test("one timeout retires a provider when another can take over, but not when it is the only one", async () => {
  let p1 = 0;
  const f = (async (url: string | URL | Request) => {
    if (String(url).includes("p1.")) {
      p1++;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  }) as typeof fetch;
  const r = new Router([provider(), p2], budget, env, { fetch: f, ...clock() });
  for (let i = 0; i < 3; i++) assert.equal((await r.chat(req)).provider, "p2");
  assert.equal(p1, 1);
  p1 = 0;
  const solo = new Router([provider()], { ...budget, maxWaitSeconds: 600 }, env, { fetch: f, ...clock() });
  await assert.rejects(solo.chat(req), NoProviderAvailable);
  assert.equal(p1, 5);
});

test("a provider that rejects its own JSON mode gets one retry without it and is not retired", async () => {
  const bodies: Record<string, unknown>[] = [];
  const f = (async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) return new Response(JSON.stringify({ error: { message: "Failed to validate JSON. Please adjust your prompt." } }), { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  }) as typeof fetch;
  const r = new Router([provider()], budget, env, { fetch: f, ...clock() });
  assert.equal((await r.chat({ ...req, schema: { name: "x", schema: { type: "object" } } })).text, "{}");
  assert.deepEqual(bodies.map((b) => "response_format" in b), [true, false]);
  assert.equal((await r.chat(req)).provider, "p1");
});

test("each stage goes to the tier it needs, and a finding is not checked by the model that made it", async () => {
  const f = fakeFetch(() => ({ content: "ok" }));
  const tiers = [
    provider({ name: "light", model: "lite", tier: "light" }),
    provider({ name: "std-a", model: "std-a", tier: "standard" }),
    provider({ name: "std-b", model: "std-b", tier: "standard" }),
    provider({ name: "strong", model: "big", tier: "strong" }),
  ];
  const r = new Router(tiers, budget, env, { fetch: f.fetch });
  const ask = async (stage: "detect" | "verify" | "decide", avoid?: string) => (await r.chat({ ...req, stage, avoid })).provider;
  assert.equal(await ask("detect"), "strong");
  assert.equal(await ask("decide"), "light");
  assert.equal(await ask("verify"), "std-a");
  assert.equal(await ask("verify", "std-a"), "std-b");
  // With quality first, verification also takes the strongest model.
  const q = new Router(tiers, { ...budget, paidFirst: true }, env, { fetch: f.fetch });
  assert.equal((await q.chat({ ...req, stage: "verify" })).provider, "strong");
});

test("detection waits a short time for a throttled strong model instead of using a weaker one", async () => {
  const c = clock();
  let strongCalls = 0;
  const f = (async (url: string | URL | Request) => {
    if (String(url).includes("p1.") && ++strongCalls === 1) return new Response("{}", { status: 429, headers: { "retry-after": "10" } });
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  }) as typeof fetch;
  const r = new Router([provider({ tier: "strong" }), { ...p2, tier: "light" }], budget, env, { fetch: f, ...c });
  assert.equal((await r.chat(req)).provider, "p1");
  assert.ok(c.elapsed() >= 10_000 && c.elapsed() < 12_000);
  // A simple step does not wait: it takes the light model at once.
  assert.equal((await r.chat({ ...req, stage: "decide" })).provider, "p2");
});

test("a paid model is used only under a cap, after the free models, and never past the cap", async () => {
  const paid = provider({ name: "paid", baseUrl: "https://p2.example/v1", apiKeyEnv: "P2_KEY", tier: "strong", paid: true, inputPrice: 1, outputPrice: 10, maxOutputTokens: 1_000 });
  const free = provider({ tier: "standard" });
  const reply = (cost?: number) => (async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1_000, completion_tokens: 500, ...(cost === undefined ? {} : { cost }) } }))) as typeof fetch;
  // No cap: the paid model is never called, even when it is the only one.
  await assert.rejects(new Router([paid], budget, env, { fetch: reply() }).chat(req), NoProviderAvailable);
  // "budget": free first; the paid model only when no free model can answer.
  const b = new Router([paid, free], { ...budget, maxUsd: 1 }, env, { fetch: reply() });
  assert.equal((await b.chat(req)).provider, "p1");
  assert.equal(b.costUsd, 0);
  // "quality": the paid model first. Cost is counted from the reported tokens: 1000 in + 500 out = $0.006.
  const q = new Router([paid, free], { ...budget, maxUsd: 0.03, paidFirst: true }, env, { fetch: reply() });
  assert.equal((await q.chat(req)).provider, "paid");
  assert.ok(Math.abs(q.costUsd - 0.006) < 1e-9);
  // The worst case of one more request is about $0.02 (2 x 1000 output tokens). After the second call it no longer fits.
  assert.equal((await q.chat(req)).provider, "paid");
  assert.equal((await q.chat(req)).provider, "p1");
  assert.ok(q.costUsd <= 0.03);
  // A provider-reported cost that is higher than our count is the one that is used.
  const r = new Router([paid], { ...budget, maxUsd: 1, paidFirst: true }, env, { fetch: reply(0.25) });
  await r.chat(req);
  assert.equal(r.costUsd, 0.25);
});

test("after one model of a service fails, the other models of that service go after a healthy service", async () => {
  const c = clock();
  let down = true;
  const f = fakeFetch((call) => (call.url.includes("p1.") && down ? { status: 503 } : { content: "ok" }));
  const strong = provider({ name: "a-strong", tier: "strong" });
  const standard = provider({ name: "a-standard", model: "m-std", tier: "standard" });
  const other = provider({ name: "b-strong", baseUrl: "https://p2.example/v1", apiKeyEnv: "P2_KEY", tier: "strong" });
  const r = new Router([strong, standard, other], budget, env, { fetch: f.fetch, ...c });
  assert.equal((await r.chat(req)).provider, "b-strong");
  // Verification prefers the standard tier, but that model is on the service that just failed.
  const verify = { ...req, stage: "verify" as const };
  assert.equal((await r.chat(verify)).provider, "b-strong");
  assert.equal(f.calls.filter((x) => x.url.includes("p1.")).length, 1);
  // Two minutes later the service gets its normal place back.
  down = false;
  c.advance(121_000);
  assert.equal((await r.chat(verify)).provider, "a-standard");
});

test("a service with trouble is still used when it is the only one", async () => {
  const c = clock();
  let n = 0;
  const f = fakeFetch(() => (n++ === 0 ? { status: 503 } : { content: "ok" }));
  const r = new Router([provider({ name: "a-strong", tier: "strong" }), provider({ name: "a-standard", model: "m-std", tier: "standard" })], budget, env, { fetch: f.fetch, ...c });
  assert.equal((await r.chat({ ...req, stage: "verify" })).text, "ok");
  assert.equal(f.calls.length, 2);
});
