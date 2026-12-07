import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProviderConfig } from "../src/config.ts";

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
}

/** Creates a repo with one commit per entry; returns the directory and commit SHAs. */
export function makeRepo(commits: Record<string, string | null>[]): { dir: string; shas: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "micronit-test-"));
  git(dir, "init", "-q", "-b", "main");
  const shas: string[] = [];
  for (const [i, files] of commits.entries()) {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) git(dir, "rm", "-q", path);
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
    }
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", `commit ${i}`);
    shas.push(git(dir, "rev-parse", "HEAD").trim());
  }
  return { dir, shas };
}

export function provider(over: Partial<ProviderConfig> = {}): ProviderConfig {
  return { name: "p1", baseUrl: "https://p1.example/v1", model: "m", apiKeyEnv: "P1_KEY", rpm: 100, tpm: 1_000_000, maxInputTokens: 50_000, maxOutputTokens: 2_000, structured: "json_object", ...over };
}

export interface FakeCall {
  url: string;
  body: { model: string; max_tokens: number; messages: { role: string; content: string }[]; response_format?: unknown };
  auth: string | null;
}

/** A fetch that answers chat completions from a handler and records every call. */
export function fakeFetch(handler: (call: FakeCall, n: number) => { status?: number; content?: string; headers?: Record<string, string>; finish?: string }): { fetch: typeof fetch; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: FakeCall = { url: String(url), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") };
    calls.push(call);
    const r = handler(call, calls.length);
    const status = r.status ?? 200;
    const payload = status === 200 ? { choices: [{ message: { content: r.content ?? "" }, finish_reason: r.finish ?? "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20 } } : { error: "x" };
    return new Response(JSON.stringify(payload), { status, headers: r.headers });
  };
  return { fetch: f as typeof fetch, calls };
}
