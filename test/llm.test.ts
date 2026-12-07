import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetExceeded, NoProviderAvailable, Router, extractJson, redact } from "../src/llm.ts";
import { fakeFetch, provider } from "./helpers.ts";

const budget = { maxInputTokens: 100_000, maxOutputTokens: 10_000, maxCalls: 10, maxWaitSeconds: 60 };
const env = { P1_KEY: "key-one-secret", P2_KEY: "key-two-secret" };
const req = { messages: [{ role: "user" as const, content: "hello" }], stage: "detect" as const };
const p2 = provider({ name: "p2", baseUrl: "https://p2.example/v1", apiKeyEnv: "P2_KEY" });

/** Virtual clock: sleeping advances time instantly. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), elapsed: () => t - 1_000_000 };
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

test("repeated server errors retire a provider; error text never carries the key", async () => {
  const logs: string[] = [];
  const c = clock();
  const f = fakeFetch((call) => (call.url.includes("p1.") ? { status: 500 } : { content: "ok" }));
  const r = new Router([provider(), p2], budget, env, { fetch: f.fetch, log: (m) => logs.push(m), ...c });
  await r.chat(req);
  // After its short back-off the provider gets one more chance, then is retired.
  await c.sleep(3_000);
  await r.chat(req);
  await c.sleep(3_000);
  await r.chat(req);
  assert.equal(f.calls.filter((x) => x.url.includes("p1.")).length, 2);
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
