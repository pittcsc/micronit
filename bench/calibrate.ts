/**
 * Measures how well the decision model separates real review claims from false
 * ones, using no generative calls.
 *
 *   node --experimental-strip-types bench/calibrate.ts
 *
 * For every local case it asks about the true defect (buggy cases) and about
 * plausible but wrong claims a detector might raise (all cases), with exactly
 * the evidence the pipeline's pre-screen sends: the claim, the file's diff, the
 * code around it and retrieved definitions.
 */
import { defaultConfig, resolveDecision } from "../src/config.ts";
import { ContextRetriever, renderSnippets } from "../src/context.ts";
import { parseDiff, renderFileDiff } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { Router } from "../src/llm.ts";
import { screenInput, SCREEN_QUESTION } from "../src/review.ts";
import type { Finding } from "../src/types.ts";
import { makeRepo } from "../test/helpers.ts";
import { CASES } from "./cases.ts";

/** Wrong claims a shallow reviewer could make. `at` is text on the line the claim points to. */
const FALSE_CLAIMS: Record<string, { file: string; at: string; title: string; body: string }[]> = {
  "missing-authz-on-new-handler": [{ file: "src/orders.js", at: "res.status(204).end();", title: "deleteOrder is vulnerable to SQL injection", body: "req.params.id is passed into the DELETE query, so an attacker can inject SQL through the id parameter." }],
  "sql-injection-in-search": [{ file: "src/orders.js", at: "requireRole(user, \"staff\");", title: "searchOrders does not check authorization", body: "searchOrders never verifies the caller's role, so any user can search every order." }],
  "check-then-act-race-on-balance": [{ file: "app/wallet.py", at: "wallet.balance -= amount", title: "withdraw can drive the balance negative", body: "withdraw subtracts the amount without checking that the wallet has enough funds, so the balance can go below zero in a single call." }],
  "map-write-under-read-lock": [{ file: "cache/cache.go", at: "if !ok {", title: "Get dereferences a missing map entry", body: "When the key is absent, e is used without checking ok, which panics with a nil dereference." }],
  "callee-contract-changed-caller-not-updated": [{ file: "src/pricing.ts", at: "return coupon.value;", title: "discountFor crashes when coupon is null", body: "coupon.value is read without a null check, so a null coupon throws a TypeError." }],
  "none-return-dereferenced": [{ file: "app/invites.py", at: "send(user.email, \"welcome\")", title: "Email header injection in resend_welcome_by_email", body: "The user-supplied email is passed to send() without validation, allowing header injection." }],
  "path-traversal-bypasses-helper": [{ file: "src/upload.js", at: "res.type(\"text/plain\").send(data.subarray(0, 2048));", title: "preview leaks the whole file", body: "preview sends the full file contents to the client without any size limit, exhausting memory for large files." }],
  "off-by-one-in-limiter": [{ file: "src/rate.ts", at: "if (recent.length > this.limit) {", title: "Rate limiter never expires old hits", body: "Old timestamps are never removed from the hits map for a key, so a client is blocked forever once it reaches the limit." }],
  "lost-lock-on-job-claim": [{ file: "app/jobs.py", at: ".order_by(Job.priority.desc(), Job.created_at)", title: "SQL injection through order_by", body: "The order_by clause is built from user input, allowing SQL injection." }],
  "unawaited-async-in-foreach": [{ file: "src/bookings.ts", at: "throw new RefundFailed(booking.id, err);", title: "cancelBooking swallows refund errors", body: "The catch block discards the error and continues, so refund failures are silently ignored." }],
  "clean-handler-follows-pattern": [
    { file: "src/orders.js", at: "const rows = await db.query(\"UPDATE orders SET archived_at", title: "archiveOrder lets a user archive another organisation's order", body: "The UPDATE is not scoped to the caller's organisation, so any staff user can archive any order by id." },
    { file: "src/orders.js", at: "requireRole(user, \"staff\");", title: "archiveOrder crashes when the user is not signed in", body: "currentUser can return null and user.orgId is then read, throwing a TypeError for unauthenticated requests." },
  ],
  "clean-sql-order-by-allowlist": [{ file: "app/report.py", at: "f\"SELECT * FROM invoices WHERE org_id = :org ORDER BY {column} DESC LIMIT :limit\",", title: "SQL injection through the sort parameter", body: "The sort value is interpolated into the SQL string with an f-string, so a caller can inject SQL through sort." }],
  "clean-callee-raises-so-no-null-check": [
    { file: "app/invites.py", at: "user = users.get(user_id)", title: "send_goodbye dereferences None when the user does not exist", body: "users.get can return None for an unknown id, and user.email then raises AttributeError." },
    { file: "app/invites.py", at: "send(user.email, \"goodbye\")", title: "Email injection via user-supplied email", body: "user.email is passed to send() unvalidated, allowing header injection." },
  ],
  "clean-path-uses-helper": [{ file: "src/upload.js", at: "await fs.rm(safeJoin(req.params.name), { force: true });", title: "Path traversal in remove", body: "req.params.name is used to build a filesystem path, so ../ sequences let a caller delete files outside the upload directory." }],
  "clean-write-under-write-lock": [
    { file: "cache/cache.go", at: "delete(c.items, key)", title: "Delete races with concurrent readers", body: "Delete mutates the map without holding the lock, racing with Get." },
    { file: "cache/cache.go", at: "func (c *Cache) Delete(key string) {", title: "Delete method lacks success feedback", body: "Delete does not report whether the key existed, so callers cannot tell if anything was removed." },
  ],
  "clean-refactor-same-behaviour": [{ file: "src/rate.ts", at: "const recent = this.recent(key, now);", title: "Refactor changes the rate-limit window", body: "The extracted recent() helper filters with a different comparison, so hits at the window boundary are now counted differently." }],
  "clean-non-crypto-random-for-jitter": [{ file: "app/jobs.py", at: "return base * (0.5 + random.random() / 2)", title: "Insecure randomness", body: "random.random() is not cryptographically secure and must not be used here; use the secrets module." }],
  "clean-slug-max-length": [{ file: "src/slug.ts", at: ".slice(0, 80)", title: "slugify can return a slug ending in a hyphen", body: "Truncating to 80 characters can cut in the middle of a hyphen run, leaving a trailing hyphen in the slug." }],
};

const cfg = defaultConfig();
const decision = resolveDecision(cfg, process.env);
if (!decision) throw new Error("GEMINI_API_KEY is required for the decision model");
const router = new Router([], { maxInputTokens: 5_000_000, maxOutputTokens: 1, maxCalls: 2_000, maxWaitSeconds: 0 }, process.env, { decision });

const rows: { name: string; real: boolean; p: number; title: string }[] = [];
for (const c of CASES) {
  const { dir, shas } = makeRepo([c.base, c.head]);
  const repo = new Repo(dir);
  const files = parseDiff(await repo.diff(shas[0]!, shas[1]!));
  const retriever = new ContextRetriever(repo, shas[1]!);
  const claims = [
    ...c.bugs.map((b) => ({ file: b.file, at: b.at, title: b.what.split(":")[0]!, body: b.what, real: true })),
    ...(FALSE_CLAIMS[c.name] ?? []).map((f) => ({ ...f, real: false })),
  ];
  for (const claim of claims) {
    const lines = (c.head[claim.file] ?? c.base[claim.file] ?? "").split("\n");
    const line = lines.findIndex((l) => l.includes(claim.at.trim())) + 1;
    if (line < 1) throw new Error(`${c.name}: anchor not found: ${claim.at}`);
    const file = files.find((f) => f.path === claim.file)!;
    const finding: Finding = { file: claim.file, startLine: line, line, severity: "high", category: "logic", title: claim.title, body: claim.body, confidence: 0, source: "llm" };
    const win = (await retriever.window(claim.file, line, 60, 40))!;
    const context = renderSnippets(await retriever.forFile(file, files, 3_000));
    const p = await router.decide(screenInput(finding, renderFileDiff(file), win.text, context), SCREEN_QUESTION);
    if (p === undefined) throw new Error("decision model did not answer");
    rows.push({ name: c.name, real: claim.real, p, title: claim.title });
  }
}

rows.sort((a, b) => b.p - a.p);
for (const r of rows) console.log(`${r.p.toFixed(3)}  ${r.real ? "REAL " : "false"}  ${r.name.padEnd(44)} ${r.title.slice(0, 70)}`);
const real = rows.filter((r) => r.real);
const fake = rows.filter((r) => !r.real);
console.log(`\n${real.length} real claims, ${fake.length} false claims, ${router.usage.calls} calls, ${router.usage.inputTokens} input tokens`);
for (const t of [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 0.9]) {
  console.log(`threshold ${t.toFixed(2)}: keeps ${real.filter((r) => r.p >= t).length}/${real.length} real, lets through ${fake.filter((r) => r.p >= t).length}/${fake.length} false`);
}
