# Micronit

Micronit reviews pull requests. It runs in GitHub Actions. It uses free model APIs or a local model. It does not need a server or a database.

## What it does

1. Micronit reads the diff of the pull request.
2. It reads related code from the repository: the full functions that the diff changes, the definitions of the symbols that the diff uses, and the callers of the functions that the diff changes.
3. A first model call lists possible defects. A large pull request is divided into more than one call.
4. A decision model gives each possible defect a probability. This model returns a number and no text, thus it is fast and uses few tokens. Micronit drops the possible defects that have a low probability.
5. A second model call checks each remaining possible defect against the current file. This call must quote the line that has the defect. It can ask Micronit to search the repository or to show a different file before it decides.
6. Micronit posts the defects that pass the check as inline review comments.
7. Micronit posts one summary comment. The summary contains a table of the changed files and a sequence diagram of the primary flow.

When a later commit corrects a defect, Micronit resolves the thread or adds a reply. It does not post the same defect again.

Micronit reports these types of defect:

- Security defects
- Missing authorization checks
- Logic errors
- Race conditions
- Regressions
- Data integrity defects
- Missing edge cases
- Large performance problems

Micronit does not report style, naming, formatting, or refactoring ideas.

Micronit also runs fixed checks that do not use a model. These checks find committed secrets, merge conflict markers, focused tests (`it.only`), and script injection in workflow files.

## Install

1. Get a free API key from [Google AI Studio](https://aistudio.google.com/apikey).
2. In the repository, open **Settings → Secrets and variables → Actions**. Add a secret with the name `GEMINI_API_KEY`.
3. Add the file `.github/workflows/micronit.yml`:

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
      - uses: pittcsc/micronit@main
        with:
          gemini-api-key: ${{ secrets.GEMINI_API_KEY }}
```

The workflow does not need a checkout step. Micronit gets the commits itself.

For production use, replace `@main` with a commit SHA.

### Optional settings

- **Resolve threads.** Set `contents: write` in `permissions`. Micronit then resolves a thread when a later commit corrects the defect. With `contents: read`, GitHub does not let the workflow resolve threads. Micronit then adds one reply that says the defect is corrected.
- **Merged pull requests.** Micronit posts nothing if the pull request was merged or closed while the review ran. To stop the job at once and not only its comments, add `closed` to the `pull_request` types, as [`examples/workflow.yml`](examples/workflow.yml) does: the new run cancels the one in progress and then ends.
- **Review only on request.** Remove the `pull_request` trigger and keep only `issue_comment`. Micronit then runs only when a collaborator writes `@micronit review` or asks a question.
- **A name and a logo.** With the workflow token, comments come from `github-actions[bot]`. To use your own name and logo, create a GitHub App in your organization (repository permissions: Contents read and write, Pull requests read and write; no webhook), install it on the repository, and save its private key as a secret. Then add this step before Micronit and pass the token:

  ```yaml
      - uses: actions/create-github-app-token@v3
        id: app
        # A pull request from a fork has no secrets: skip the step there and use the workflow token.
        if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
        with:
          client-id: <the client ID of your app>
          private-key: ${{ secrets.MICRONIT_APP_PRIVATE_KEY }}
      - uses: pittcsc/micronit@main
        with:
          github-token: ${{ steps.app.outputs.token || github.token }}
  ```

  Micronit finds its earlier comments by account name. After the change, it posts one new summary on pull requests that it reviewed before.
- **Ask Micronit in a comment.** Add an `issue_comment` trigger with `types: [created]` (see [`examples/workflow.yml`](examples/workflow.yml)). A collaborator can then write a comment on a pull request:
  - `@micronit review` (or `/micronit review`) starts a new full review of the current commit.
  - `@micronit <question>`, for example `@micronit does this change the role check?`, gets an answer in a new comment. Micronit reads the diff for the answer. It does not read the rest of the repository for a question.
  - Only the owner, members and collaborators can do this. Comments from other people are ignored, so they cannot use your model quota. `@micronit` is not a GitHub account, so GitHub does not suggest the name when you type it.

### Pull requests from forks

GitHub does not give secrets to pull requests from forks. The token is also read-only. In this condition, Micronit runs only the fixed checks. It shows the results as annotations on the changed lines. It does not post comments.

To get full reviews for forks, use the two workflow files in [`examples/workflow-forks.yml`](examples/workflow-forks.yml).

Do not use `pull_request_target` unless it is necessary. Since December 2026, GitHub blocks this event on public repositories. An administrator must add an Actions policy to permit it.

### Action inputs

| Input | Function |
|---|---|
| `gemini-api-key` | Key for Google Gemini. |
| `cerebras-api-key` | Key for Cerebras. |
| `groq-api-key` | Key for Groq. |
| `openrouter-api-key` | Key for OpenRouter. |
| `nvidia-api-key` | Key for NVIDIA NIM. |
| `llm-api-key` | Key for a custom provider that you set in `.micronit.yml`. |
| `sarif` | Path to a SARIF file from a different analyzer. Micronit checks the results that are on added lines. |
| `fail-on` | The job fails if a finding has this severity or a higher severity. The default is `none`. |
| `github-token` | The default is the workflow token. |
| `force` | Set to `true` to review a commit again. |
| `pr-number` | The pull request number, for events that do not include it. |

## Configuration

All settings are optional. Put a file with the name `.micronit.yml` in the root of the repository. The file [`examples/micronit.yml`](examples/micronit.yml) shows each setting and its default value.

```yaml
instructions: |
  - Each handler in api/ must call requireRole before it uses the database.
  - Amounts of money are integer cents.
review:
  min_severity: medium
  min_confidence: 0.7
  max_comments: 8
paths:
  ignore: ["docs/**"]
```

Other settings in the `review` section:

| Setting | Default | Function |
|---|---|---|
| `summary` | `true` | Adds the table of changed files to the summary comment. |
| `diagram` | `true` | Adds the sequence diagram to the summary comment. |
| `max_lookup_rounds` | 2 | The number of times the second model call can ask for more code. |
| `detect_chunk_tokens` | 12,000 | The maximum size of one detection call. |
| `detect_passes` | 1 | A value of 2 or 3 adds detection calls that each look for one type of defect. These calls use more of the daily quota. |
| `detect_mode` | `balanced` | Experiment. `recall` tells the detection call to report all defects that are possible (maximum 15, not 8). The verification step removes the incorrect ones. |
| `detect_pass_models` | `same` | Experiment, for `detect_passes` of 2 or more. `different` makes the second pass prefer a model that did not answer the first pass. |
| `detect_pass_context` | `all` | Experiment, for `detect_passes` of 2 or more. `mixed` gives the second pass only the diff, without code from the repository. |

Use `instructions` to give the rules of your codebase. Both model calls get this text.

Micronit reads the file from the base branch. A pull request cannot change the rules for its own review.

An unknown key is an error. Thus, a spelling error does not go unseen.

### Providers

| Provider | Secret | Default model | Notes |
|---|---|---|---|
| Gemini | `GEMINI_API_KEY` | `gemini-4-hydrogen` | The free tier permits 20 requests each day for each strong model. Micronit then uses the subsequent model in its list: `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`. Google can use free-tier data to improve its products. Use a different provider for private code. |
| Cerebras | `CEREBRAS_API_KEY` | `gpt-oss-120b` | The free tier permits 5 requests each minute. |
| Groq | `GROQ_API_KEY` | `openai/gpt-oss-120b` | The free tier permits 8,000 tokens each minute and a limited number of tokens each day for each model. Micronit sends small parts of the diff. When the daily limit of a model is used, Micronit uses `qwen/qwen3.8-27b` and then `openai/gpt-oss-20b`. |
| NVIDIA NIM | `NVIDIA_API_KEY` | `nvidia/nemotron-3-ultra-550b-a55b` | Then `moonshotai/kimi-k3.1-pro`, which is slower and fails more frequently. NVIDIA gives free access for development and tests. Read the NVIDIA terms before you use it for production. The limits are not measured yet. |
| OpenRouter | `OPENROUTER_API_KEY` | `nvidia/nemotron-3-ultra-550b-a55b:free` | Then `recursive/flint-v1.1:free`. The free tier permits 50 requests each day. Free models can keep your prompts for training. The quality is not measured yet. |
| Ollama | None. Set `MICRONIT_OLLAMA=1`. | `qwen2.5-coder:7b` | For self-hosted runners and local use. In the benchmark, an 8B model found the defects in small test pull requests but found none in 10 real pull requests. Use a larger model. |
| Custom | Your selection | Your selection | Any endpoint that is compatible with the OpenAI chat API. Set it in `.micronit.yml`. |

### Which model does which step

Each model has a tier: `strong`, `standard`, or `light`. Micronit gives each step to the tier that it needs:

| Step | First selection | Reason |
|---|---|---|
| Detection | `strong`, then `standard`, then `light` | Detection finds the defects. It gets the best model. If a strong model is rate limited for 20 seconds or less, Micronit waits for it. |
| Verification | `standard`, then `strong`, then `light` | The decision model does the first check. This keeps the daily quota of the strong models for detection. Micronit prefers a model that is not the model that found the defect. |
| Summary, diagram, and yes or no steps | `light`, then `standard`, then `strong` | These steps are simple. |

If a model is rate limited or fails, Micronit uses the subsequent model. In a tier, the sequence of the providers is the sequence of the table.

We recommend two keys: Gemini (for the decision model and the lite models) and Groq (for a second strong model).

Free-tier limits and model names change frequently. You can change each preset value in `.micronit.yml`. You can also set `MICRONIT_<PROVIDER>_MODEL` in the `env` of the job.

To set your own list of models for one provider, use `fallback_models` in `.micronit.yml`.

### Paid models (optional)

Micronit does not use a paid model unless you set a profile and a limit in `.micronit.yml`:

```yaml
budget:
  profile: budget          # free (default), budget, or quality
  max_usd_per_review: 0.02
  max_usd_per_pr: 0.10
```

- `free`: Micronit calls no paid model.
- `budget`: Micronit calls a paid model only if no free model can do the request.
- `quality`: Micronit calls the paid models first, and uses a strong model for verification.

The paid preset uses your OpenRouter key: `openai/gpt-oss-120b` (0.09 USD for 1M input tokens, 0.36 USD for 1M output tokens), then `deepseek/deepseek-v4-flash`. To add a different paid model, set `paid: true`, `input_price`, and `output_price` on a provider.

The limits are hard. Before each paid request, Micronit calculates the maximum cost of the request. If that cost does not fit below the limit, Micronit does not send the request. Micronit counts reasoning tokens, lost replies, and the cost that the provider reports. The summary comment shows the cost.

Micronit has no server, thus it cannot count the cost of a month across all pull requests. For a monthly limit, set a credit limit on the API key at the provider. OpenRouter permits a limit for each key.

### Decision model

With a Gemini key, Micronit uses the Gemini Decisions API (`gemini-decision-1`) for questions that have a yes or no answer:

- Does this diff contain a defect, and of which type (security, behaviour, concurrency, regression)? Micronit gives the answer to the first model call as a hint. If the probability is 0.9 or more and the first model call finds nothing, Micronit makes one more call that looks only for that type. Set `decision.triage: false` to stop this.
- Is this possible defect real? Micronit drops the possible defect if the probability is less than `decision.gate` (default 0.3).
- Did the new commit correct this earlier finding?

If no generative model is available, Micronit posts only the findings that have a probability of `decision.accept` (default 0.9) or more. The summary says that the full check did not occur.

`decision.skip_below` (default 0, which is off) is for experiments. If the highest probability for a part of the diff is less than this value, Micronit does not send that part to a model. On real pull requests, a value of 0.15 kept 97% of the known defects and a value of 0.2 kept 90%. See [docs/BENCHMARK.md](docs/BENCHMARK.md).

A model reply is an answer only if it has a `findings` list. An empty list means "no defect". For all other replies (`{}`, no text, text that is not JSON), Micronit asks one more time. If the second reply is also incorrect, the summary says that this part of the diff has no review.

Without a Gemini key, Micronit does these steps with the usual model. Set `decision.enabled: false` to stop the use of the decision model.

GitHub Models stopped operation in July 2026. No hosted model operates with only the workflow token. Thus, one key is necessary.

## Security

Micronit assumes that the author of a pull request can be hostile.

- Micronit does not run or check out code from the pull request. It fetches the commits into a bare repository. It reads them with `git show`, `git grep`, and `git diff`.
- The job needs only `contents: read` and `pull-requests: write`.
- The model does not get the token or the API keys.
- Micronit puts all repository content between tags that contain a random value. The prompt tells the model that this content is data.
- The model has no tools. Its output is JSON. Micronit examines each field before it uses the output.
- A fixed check finds text in the diff that gives instructions to an AI reviewer. The model cannot change the result of this check.
- Micronit removes user mentions, links, images, and HTML from model text before it posts the text.
- Micronit hides secrets in the diff before it sends the diff to a provider.
- A custom provider URL must use HTTPS. HTTP is permitted only for localhost. Requests do not follow redirects.

## Limits

| Setting | Default | Result when the limit is reached |
|---|---|---|
| `max_input_tokens_per_run` | 400,000 | The run stops. Micronit posts the checked findings and says that the review is not complete. |
| `max_output_tokens_per_run` | 40,000 | Same as above. |
| `max_calls_per_run` | 40 | Same as above. |
| `max_tokens_per_pr` | 3,000,000 | Subsequent runs on the pull request do only the fixed checks. |
| `max_candidates` | 15 | Micronit checks only the most severe possible defects. |
| `max_wait_seconds` | 240 | The run stops waiting for rate limits. |

Micronit does not post a possible defect that the second model call did not check.

## Subsequent commits

- Micronit examines only the files that changed after the last review.
- Micronit does not post a finding again.
- Micronit closes a thread when a later commit corrects the defect.

Micronit keeps its state in the pull request. Each comment contains a hidden mark. The summary comment contains the last reviewed commit and the token count. Micronit uses only the marks in its own comments.

## Automatic approval

Micronit can approve a pull request. This is off by default. Use it only if you accept that Micronit does not find all defects: on the benchmark of real pull requests it found about half of the known defects. An approval means "the review found nothing", not "the change is correct".

To turn it on, add this to `.micronit.yml` on the base branch:

```yaml
approve:
  mode: safe
```

Micronit approves a commit only if all of these conditions are true:

- The review is complete. A model read each changed file.
- The review has no findings, the detector raised no possible defect, and no earlier Micronit finding is open.
- The decision model gave a risk estimate for each part of the change, and the highest estimate is below `max_risk`.
- The change is not larger than `max_changed_lines`.
- The change does not touch `.github/**`, the Micronit configuration, or a path in `never`.
- The pull request is not a draft.

If a later commit does not meet the conditions, Micronit dismisses its earlier approval. The summary comment gives the reason each time.

| Key | Default | Function |
|---|---|---|
| `approve.mode` | `off` | `safe` turns automatic approval on. |
| `approve.max_changed_lines` | `300` | Largest change, added plus removed lines, that Micronit can approve. |
| `approve.max_risk` | `0.2` | The highest risk estimate must be below this value. |
| `approve.never` | `[]` | More paths that always need a human review. |
| `approve.allow_unreviewed` | `[]` | Files that can change without a model reading them, for example `**/*.png`. Ignored files, binary files and deleted files prevent an approval unless they match. |

Requirements and limits:

- A Gemini key is necessary, because the risk estimate comes from the decision model.
- In the repository settings, under Actions > General, select "Allow GitHub Actions to create and approve pull requests". Without it, GitHub refuses the approval.
- GitHub does not count the approval if the branch rule requires a code owner review.
- The configuration is read from the base branch. A pull request cannot turn approval on for itself.
- Text in a pull request can try to persuade a model that the change is safe. The size limit, the risk estimate and the `never` paths reduce this risk. They do not remove it. Do not use automatic approval as the only review of code that handles secrets, payments or access control.

## Local use

```sh
npm ci && npm run build
GEMINI_API_KEY=... node dist/cli.js review --base main --verbose
```

The command reviews the committed changes on the current branch. It prints the findings. It does not post them.

To use a local Ollama model, set `MICRONIT_OLLAMA=1` and `MICRONIT_OLLAMA_MODEL=<model>`.

## Benchmark

The directory `bench/` contains the benchmark runner and two suites:

- `local`: 18 small pull requests. 10 contain a known defect. 8 are correct.
- `martian`: 50 pull requests from the [Martian code review benchmark](https://github.com/withmartian/code-review-benchmark).

```sh
node --experimental-strip-types bench/run.ts --suite local
```

A pull request that fails counts as zero defects found. The result also shows how many known defects stay after each stage: detection, the decision gate, and publication.

The runner measures precision, recall, the false positive rate on correct pull requests, time, and tokens for each pull request.

Options of the runner:

| Option | Function |
|---|---|
| `--limit 10` | Runs only the first 10 pull requests. Use it when the daily quota is small. |
| `--judge decision` | The decision model decides if a finding agrees with a known defect. This uses no quota of the generative models. |
| `--providers gemini,groq` | Uses only the providers with these names. A fallback model has the name `provider:model`. |
| `--resume` | Continues a run that has the same `--label`. It keeps the pull requests that finished and runs the others. It stops when the daily quota is used. Run it again on the subsequent day. |
| `--chunk-tokens 30000` | Sets `review.detect_chunk_tokens` for the run. |
| `--passes 3` | Sets `review.detect_passes` for the run. |
| `--split dev` | Martian suite only. `dev` uses the 37 pull requests for development. `heldout` uses the 13 that are kept for the final measurement. The default is `all`. |
| `--set detectMode=recall` | Sets one configuration value for the run. Use it again for more values, for example `--set decision.skipBelow=0.15`. |
| `--no-context`, `--no-verify`, `--no-decision` | Stops one part of the pipeline, to measure its effect. |

[docs/BENCHMARK.md](docs/BENCHMARK.md) gives the method and the measured results:

- On the local suite, the free Gemini lite model with the decision model had a precision of 1.00 and a recall of 0.90. The median time was 7 seconds.
- On the Martian suite, the same models had a precision of 0.58 and a recall of 0.10. The paid tools in that benchmark find more defects.
- On 10 real pull requests from the Martian suite with 31 known defects, the strong free model (Nemotron) had a precision of 0.57 and a recall of 0.45. The median time was approximately 10 minutes for each pull request.
- Recall mode, a second detection pass, and a second detection model gave no confirmed improvement on those 10 pull requests. The last two used 1.3 to 1.6 times the tokens. The defaults did not change.
- On 20 real pull requests with 60 known defects, the precision was 0.50 and the recall was 0.40. Recall mode gave the same result (0.48 and 0.42).
- Detection requests of half the size gave no improvement on those 20 pull requests (precision 0.58, recall 0.33), and 6 reviews stopped at the default limits. The default size did not change.
- Without the decision model, the same 20 pull requests gave a precision of 0.51 and a recall of 0.35, with 10% more generative requests. The difference from the review with the decision model is not confirmed.
- Without codebase context, the same 20 pull requests gave a precision of 0.60 and a recall of 0.32, with 35% fewer generative tokens. The difference is not confirmed. Context stays on.

## Development

```sh
npm ci
npm run check
```

`npm run check` does the type check, the tests, and the build.

Micronit has one runtime dependency (`yaml`). The build puts it in `dist/`. The directory `dist/` is in the repository because GitHub runs actions directly from the repository.

| Path | Contents |
|---|---|
| `src/diff.ts` | Diff parser and line numbers |
| `src/git.ts` | Read-only git commands |
| `src/context.ts` | Search for related code |
| `src/static.ts` | Fixed checks and SARIF input |
| `src/llm.ts` | Provider selection, rate limits, and budgets |
| `src/prompts.ts` | Prompts and secret masking |
| `src/review.ts` | The two model stages |
| `src/walkthrough.ts` | Table of changes and sequence diagram |
| `src/publish.ts` | Comment format and state |
| `src/github.ts` | GitHub API calls |
| `src/run.ts` | Pull request sequence |
| `bench/` | Benchmark suites and runner |

## Related work

Micronit uses ideas from [PR-Agent](https://github.com/The-PR-Agent/pr-agent): line numbers in the diff, hidden marks for state, and a retry for each comment when GitHub rejects a review. Micronit does not contain code from PR-Agent.

## License

MIT
