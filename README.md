# Micronit

AI pull request review that runs entirely inside GitHub Actions on free-tier or local models. No server, no database, no paid infrastructure.

Micronit reads the diff and the code around it, looks for real defects, checks each suspected defect against the current code in a second independent pass, and posts only what survives as inline review comments.

- **Finds bugs, not style.** Security holes, missing authorization, logic errors, races, regressions, data-integrity and edge-case defects. No naming, formatting or "consider refactoring" comments.
- **Two stages.** A detection pass proposes candidates; a separate verification pass per candidate must confirm it against the file, quote the line it hinges on, and clear a confidence threshold.
- **Codebase-aware.** For each changed file it retrieves the full body of touched functions, definitions of the symbols the change uses, call sites of functions the change modifies, and the file outline. Git only; no vector database.
- **Deterministic checks alongside the model.** Committed secrets, merge-conflict markers, focused tests and workflow script injection are reported directly. Pattern matches that need judgement (SQL built by interpolation, disabled TLS verification, unverified JWTs, and others) and SARIF from any analyzer are sent through verification first.
- **Quiet on later pushes.** Only files changed since the last review are searched again, findings already raised are never repeated, and threads are resolved once the code is fixed.
- **Bounded.** Token, call and wait budgets per run, a token cap per pull request, and client-side rate limiting with fallback across providers.

## Install

1. Get one free model key. [Google AI Studio](https://aistudio.google.com/apikey) is the default; Cerebras, Groq and OpenRouter free tiers also work, and any combination gives automatic fallback.
2. Add it as a repository secret named `GEMINI_API_KEY` (Settings → Secrets and variables → Actions).
3. Add `.github/workflows/micronit.yml`:

```yaml
name: Micronit review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: micronit-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: pittcsc/micronit@main   # pin to a commit SHA in production
        with:
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
```

That is the whole setup. There is no checkout step and nothing to install: the action fetches what it needs itself.

Optional additions:

- **Resolve threads instead of replying.** GitHub lets a workflow token resolve review threads only with `contents: write`. With `contents: read`, Micronit closes a fixed thread with a short "Addressed" reply instead. Grant `contents: write` if you want the thread collapsed.
- **Review on demand.** Add an `issue_comment` trigger (`types: [created]`); a collaborator can then comment `/micronit review` on a pull request.

### Pull requests from forks

GitHub gives fork pull requests no secrets and a read-only token under `pull_request`. Out of the box, Micronit then runs its deterministic checks only and reports them as annotations on the changed lines, without commenting.

For full reviews of fork pull requests, use the two-file `workflow_run` setup in [`examples/workflow-forks.yml`](examples/workflow-forks.yml). It runs from the default branch with secrets after an unprivileged trigger workflow finishes.

`pull_request_target` also works, but since December 2026 GitHub blocks that event on public repositories unless an admin adds an Actions event policy that allows it (Settings → Actions → Policies), so it is not the recommended path.

### Action inputs

| Input | Purpose |
|---|---|
| `gemini-api-key`, `cerebras-api-key`, `groq-api-key`, `openrouter-api-key` | Provider keys. Any that are set are used, in that order. |
| `llm-api-key` | Key for a custom OpenAI-compatible provider declared in `.micronit.yml`. |
| `sarif` | Path to a SARIF file from an earlier step (Semgrep, CodeQL, gosec…). Results on added lines are verified, then posted. |
| `fail-on` | Fail the check at this severity or above (`none` by default). |
| `github-token` | Defaults to the workflow token. |
| `force`, `pr-number` | Re-review an already reviewed commit; review a specific pull request from another event. |

## Configure

Everything is optional. Put a `.micronit.yml` in the repository root; see [`examples/micronit.yml`](examples/micronit.yml) for every key with its default.

```yaml
instructions: |
  - Every handler under api/ must call requireRole before touching the database.
  - Money is integer cents. Flag floating-point arithmetic on amounts.
review:
  min_severity: medium
  min_confidence: 0.7
  max_comments: 8
paths:
  ignore: ["docs/**"]
```

`instructions` is where the review gets specific to your codebase. State invariants a newcomer would not know; both stages receive them.

The file is read from the **base branch**. A pull request cannot change its own review rules, provider list or budgets. Unknown keys are errors, so a typo fails loudly instead of doing nothing.

### Providers

| Provider | Secret | Default model | Notes |
|---|---|---|---|
| Gemini | `GEMINI_API_KEY` | `gemini-4-hydrogen` | Largest context. Google may use free-tier prompts to improve its products; prefer another provider for private code. |
| Cerebras | `CEREBRAS_API_KEY` | `gpt-oss-120b` | 5 requests/minute on the free tier. |
| Groq | `GROQ_API_KEY` | `openai/gpt-oss-120b` | Small per-minute token allowance, so diffs are split into small chunks. |
| OpenRouter | `OPENROUTER_API_KEY` | `recursive/flint-v1.1:free` | 50 requests/day unless the account has ever bought credits. |
| Ollama | none (`MICRONIT_OLLAMA=1`) | `qwen2.5-coder:7b` | Self-hosted runner or local CLI. Small models miss most non-obvious bugs. |
| Any OpenAI-compatible endpoint | your choice | your choice | Declare under `providers:` in `.micronit.yml`. |

Free-tier limits and model names change often. Every preset field (`model`, `rpm`, `tpm`, `max_input_tokens`, …) can be overridden in `.micronit.yml`, and a model can be swapped without a config file by setting `MICRONIT_<PROVIDER>_MODEL` in the job's `env`.

GitHub Models, which used to allow keyless inference with the workflow token, was retired in July 2026. There is currently no hosted model that works with `GITHUB_TOKEN` alone, which is why one key is required.

## How it works

```
pull request event
  │
  ├─ fetch head + merge-base commits into a bare repo (read-only, nothing checked out)
  ├─ load .micronit.yml from the base branch
  ├─ parse the diff; drop ignored paths
  │
  ├─ stage 0  deterministic checks on added lines ──────────────► direct findings
  │                                           └─ pattern hints ─┐
  ├─ context  per file: enclosing functions, definitions,       │
  │           callers, outline (one `git grep` index)           │
  ├─ stage 1  detection, chunked to the provider's window ──► candidates
  │           each candidate must quote a line that exists in the diff
  ├─ stage 2  verification, one candidate per call, against the current file
  │           must return "confirmed", evidence found in the file, confidence ≥ threshold
  │
  ├─ drop findings already raised on this pull request
  ├─ post one review with inline comments; update the summary comment
  └─ resolve earlier threads whose code was changed and no longer has the defect
```

Design choices that matter for accuracy:

- **Quotes over line numbers.** Models miscount lines far more often than they misquote code. Each candidate carries the line it is about; Micronit anchors the comment to where that text actually is, and drops the candidate when the text is nowhere in the diff.
- **Verification sees different input from detection.** The verifier gets the claim, the whole region of the current file, and the definitions of the identifiers the claim names, and is told most claims are wrong. A confirmation whose evidence line is not in the file is downgraded.
- **Static hints never post directly** unless the rule is exact (a credential format, a conflict marker). Raw analyzer output is known to lower review precision; verified analyzer output does not.
- **State lives in the pull request.** Each comment carries a hidden fingerprint (file, category, anchored line text), and the summary comment carries the last reviewed commit and tokens spent. Only markers on comments written by the workflow's own account are trusted.

## Security model

The job holds a model key and a token that can comment, and in the fork setup it runs for pull requests from strangers. The design assumes the pull request author is hostile.

- **No pull request code is ever executed or checked out.** Commits are fetched into a bare repository in a temp directory and read with `git show` / `git grep` / `git diff`, with hooks, external diff drivers and textconv disabled. There is no `npm install`, no build, no test run.
- **Minimal token.** `contents: read` and `pull-requests: write` (`contents: write` only if you opt in to thread resolution). The model never sees the token or any key.
- **Prompt injection.** All repository and pull request content is wrapped in tags carrying a per-run random nonce, and the model is told that content inside is data. More importantly, the model has no tools: its only output is JSON that is validated field by field. The worst a successful injection can do is add or suppress a finding. Text addressed to an AI reviewer in added lines is flagged by a deterministic rule that the model cannot influence.
- **Output is sanitized before posting.** Model-written text cannot mention users, reference issues, embed images or links (a classic exfiltration path), inject HTML, or forge Micronit's own state markers.
- **Secrets in diffs are masked** before any text is sent to a model provider, and reported by a deterministic rule that never echoes the value.
- **Configuration is trusted at the level of the base branch.** Whoever can push there can already edit workflows. Custom provider URLs must be HTTPS (plain HTTP is allowed for localhost only), and requests never follow redirects, so a key cannot be bounced to another host.

## Cost control

| Limit | Default | Effect when reached |
|---|---|---|
| `max_input_tokens_per_run` | 400,000 | Run stops; verified findings so far are posted and the summary says the review is partial. |
| `max_output_tokens_per_run` | 40,000 | Same. |
| `max_calls_per_run` | 40 | Same. |
| `max_tokens_per_pr` | 3,000,000 | Later runs on that pull request do deterministic checks only. |
| `max_candidates` | 15 | Only the most severe candidates are verified. |
| `max_wait_seconds` | 240 | Run stops waiting on rate limits and reports a partial review. |
| per-provider `rpm` / `tpm` | preset | Requests are spaced out client-side; a throttled provider is skipped for the next in the chain. |

Candidates that could not be verified are never posted. On free tiers the cost is $0; the limits exist so that pointing Micronit at a paid endpoint cannot produce a surprise.

## Run locally

```sh
npm ci && npm run build
GEMINI_API_KEY=... node dist/cli.js review --base main --verbose --show-rejected
```

The CLI runs the same pipeline on committed changes of the current branch and prints findings instead of posting them. `MICRONIT_OLLAMA=1 MICRONIT_OLLAMA_MODEL=<model>` uses a local Ollama instead of a hosted key.

## Benchmark

See [docs/BENCHMARK.md](docs/BENCHMARK.md) for the method, the measured results and what was changed because of them.

## Development

```sh
npm ci
npm run check   # typecheck, tests, build
```

Runtime dependencies: one (`yaml`), bundled into `dist/`. Everything else is the Node standard library. `dist/` is committed because GitHub runs actions straight from the repository.

| Path | Contents |
|---|---|
| `src/diff.ts` | Unified diff parsing, line mapping, numbered rendering |
| `src/git.ts` | Read-only git access |
| `src/context.ts` | Definition index and context retrieval |
| `src/static.ts` | Deterministic rules, SARIF intake |
| `src/llm.ts` | Provider router: fallback, rate limiting, budgets |
| `src/prompts.ts` | Prompts, untrusted-content fencing, secret masking |
| `src/review.ts` | Detection, candidate validation, verification |
| `src/publish.ts` | Comment formatting, sanitizing, fingerprints, state |
| `src/github.ts` | GitHub REST and GraphQL calls |
| `src/run.ts` | Pull request orchestration |
| `bench/` | Benchmark suites and runner |

## Prior art

Ideas borrowed from [PR-Agent](https://github.com/The-PR-Agent/pr-agent) (numbered hunks, hidden-marker state, per-comment fallback when a batch review is rejected), and from published write-ups by Greptile, Cursor and the SWR-Bench authors on what does and does not reduce false positives. No code is shared with those projects.

## License

MIT
