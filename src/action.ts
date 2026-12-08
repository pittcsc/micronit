import { appendFileSync, readFileSync } from "node:fs";
import { GitHub } from "./github.ts";
import { redact } from "./llm.ts";
import { answerQuestion, parseCommand } from "./mention.ts";
import { runOnPullRequest } from "./run.ts";
import { SEVERITIES, type Severity } from "./types.ts";

/** Action inputs arrive as INPUT_<NAME> with the name upper-cased; hyphens are kept. */
function input(name: string): string {
  return (process.env[`INPUT_${name.toUpperCase()}`] ?? process.env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`] ?? "").trim();
}

const KEY_INPUTS: Record<string, string> = {
  "gemini-api-key": "GEMINI_API_KEY",
  "cerebras-api-key": "CEREBRAS_API_KEY",
  "groq-api-key": "GROQ_API_KEY",
  "openrouter-api-key": "OPENROUTER_API_KEY",
  "nvidia-api-key": "NVIDIA_API_KEY",
  "llm-api-key": "MICRONIT_LLM_API_KEY",
};

interface EventPayload {
  pull_request?: { number: number };
  issue?: { number: number; pull_request?: unknown };
  comment?: { body?: string; author_association?: string; user?: { login?: string } };
  workflow_run?: { event?: string; head_sha?: string; head_repository?: { full_name?: string }; pull_requests?: { number: number }[] };
}

async function main(): Promise<number> {
  const secrets: string[] = [];
  const env = { ...process.env };
  for (const [name, envName] of Object.entries(KEY_INPUTS)) {
    const v = input(name);
    if (!v) continue;
    env[envName] = v;
    secrets.push(v);
    console.log(`::add-mask::${v}`);
  }
  const token = input("github-token") || env.GITHUB_TOKEN || "";
  if (!token) throw new Error("no GitHub token: set the github-token input");
  secrets.push(token);
  const log = (msg: string): void => console.log(redact(msg, ...secrets));

  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? "", "utf8")) as EventPayload;
  let prNumber = Number(input("pr-number")) || event.pull_request?.number;
  let force = input("force") === "true";

  let question: string | undefined;
  if (!prNumber && event.issue?.pull_request && event.comment) {
    // Comment trigger: only people with write access may spend the model budget on demand.
    const allowed = ["OWNER", "MEMBER", "COLLABORATOR"].includes(event.comment.author_association ?? "");
    const command = allowed ? parseCommand(event.comment.body ?? "") : undefined;
    if (!command) {
      log("comment is not a Micronit command from a collaborator; nothing to do");
      return 0;
    }
    prNumber = event.issue.number;
    if (command.kind === "ask") question = command.question;
    else force = true;
  }
  const gh = new GitHub({ token, repository: env.GITHUB_REPOSITORY ?? "", apiUrl: env.GITHUB_API_URL });

  const wr = event.workflow_run;
  if (!prNumber && wr?.head_sha && wr.event?.startsWith("pull_request")) {
    // The payload lists the pull request only for same-repository branches; for forks, look it up by head commit.
    prNumber = wr.pull_requests?.[0]?.number ?? (await gh.findPullByHead(wr.head_sha, wr.head_repository?.full_name));
    if (!prNumber) {
      log(`no open pull request has head ${wr.head_sha.slice(0, 7)}; nothing to do`);
      return 0;
    }
  }
  if (!prNumber) {
    log("this event has no pull request; nothing to do");
    return 0;
  }

  const serverUrl = (env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  if (question !== undefined) {
    await answerQuestion({ gh, prNumber, question, asker: event.comment?.user?.login ?? "a collaborator", env, serverUrl, token, log });
    return 0;
  }

  const outcome = await runOnPullRequest({
    gh,
    prNumber,
    env,
    serverUrl,
    token,
    sarifPath: input("sarif") || undefined,
    force,
    log,
    emit: (annotations, summary) => {
      for (const line of annotations) console.log(line);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    },
  });
  if (outcome.status === "skipped") log(`skipped: ${outcome.reason}`);

  const failOn = input("fail-on");
  if (failOn && failOn !== "none") {
    if (!SEVERITIES.includes(failOn as Severity)) throw new Error(`fail-on must be one of: none, ${SEVERITIES.join(", ")}`);
    const limit = SEVERITIES.indexOf(failOn as Severity);
    const blocking = outcome.findings.filter((f) => SEVERITIES.indexOf(f.severity) <= limit);
    if (blocking.length > 0) {
      console.log(`::error::${blocking.length} finding(s) at or above "${failOn}" severity`);
      return 1;
    }
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: Error) => {
    console.log(`::error::Micronit failed: ${String(e.message).replace(/\r?\n/g, " ").slice(0, 500)}`);
    process.exit(1);
  },
);
