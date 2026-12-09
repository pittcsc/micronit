# Benchmark

This file gives the measured results of Micronit, the method, and the changes that the results caused. All runs used free model access. The cost of each run was 0 USD.

Date of the runs: 2026-12-07.

## Method

There are two suites. The script `bench/run.ts` runs them.

**Local suite.** `bench/cases.ts` contains 18 small pull requests. Ten have one known defect. Eight are correct but look like they have a defect. A finding is a true positive if it is on the file and within 4 lines of the known defect. The score does not use a model.

**Martian suite.** The [Martian Code Review Bench](https://github.com/withmartian/code-review-benchmark) contains 50 real pull requests from 5 open-source projects, with 173 defects that human reviewers confirmed. A model decides if a finding agrees with a known defect. In these runs, the judge was `gemini-3.5-flash-lite`. This is a weaker judge than the benchmark authors used. Thus, do not compare these numbers directly with the published numbers.

A finding that is correct but is not in the list of known defects counts as a false positive. Thus, the precision on this suite is a lower limit.

```
node --experimental-strip-types bench/run.ts --suite local --label my-run
node --experimental-strip-types bench/run.ts --suite martian --prefetch
node --experimental-strip-types bench/run.ts --suite martian --label my-run
node --experimental-strip-types bench/calibrate.ts
```

## Results: local suite

| Configuration | Precision | Recall | False positives on correct PRs | Median time | Tokens per PR | Calls per PR |
|---|---|---|---|---|---|---|
| `qwen3:8b` on a laptop (Ollama), no decision model | 0.80 | 0.80 | 2 of 8 | 82 s | 3,595 | 3 to 4 |
| `gemini-3.5-flash-lite` + `gemini-decision-1` | 1.00 | 0.90 | 0 of 8 | 7 s | 2,641 | 2.2 |

| NVIDIA `nemotron-3-ultra-550b-a55b` + `gemini-decision-1` | 1.00 | 1.00 | 0 of 8 | 31 s | 5,379 | - |
| NVIDIA `kimi-k3.1-pro` + `gemini-decision-1` | 1.00 | 1.00 | 0 of 8 | 149 s | - | - |
| NVIDIA `minimax-m3.1-flash` + `gemini-decision-1` | 0.86 | 1.00 | 2 of 8 | 128 s | - | - |

The three NVIDIA runs are from 2026-12-08, with the rule that only a `findings` list is an answer. No model gave a reply that broke this rule. Nemotron had no failed request and all 18 runs were complete. Kimi had 39 failed requests (most were "queue overloaded" errors from NVIDIA) and 2 incomplete runs. MiniMax had 20 failed requests and 2 incomplete runs. Thus Nemotron is the first NVIDIA model in the preset. This suite is small and easy: it shows that a model is sound, not that it is good on real pull requests.

`gemini-4-hydrogen` found 7 of the first 7 defects with no false positive. The run then stopped because the free tier permits 20 requests each day for this model.

## Results: decision model

`bench/calibrate.ts` asks `gemini-decision-1` about 10 true claims and 21 false claims on the local suite. It gives the same evidence that the pipeline gives. The model returns a probability and no text.

| Threshold | True claims kept | False claims let through |
|---|---|---|
| 0.10 | 10 of 10 | 5 of 21 |
| 0.20 | 10 of 10 | 2 of 21 |
| 0.30 | 10 of 10 | 1 of 21 |
| 0.90 | 10 of 10 | 1 of 21 |

The lowest score of a true claim was 0.92. The 31 questions used 22,895 input tokens and 0 output tokens. Each answer came in approximately 0.3 seconds.

On the Martian suite the separation is less clear. True findings had scores from 0.58 to 0.99. One true candidate had a score of 0.13 and was dropped.

### Decision model on a diff

`bench/triage.ts` gives the decision model only the diff of each local case and asks 4 questions, one for each type of defect. The result is the highest of the 4 probabilities.

| Cases | Highest probability |
|---|---|
| 9 of the 10 cases with a defect | 0.89 to 0.98 |
| 1 case with a defect (the cause is in a different file) | 0.31 |
| The 8 correct cases | 0.05 to 0.56 |

The type with the highest probability was the correct type in 8 of the 9 cases. The 18 cases used 73 requests and 21,814 input tokens. One request with 4 questions gives the same answers and counts the input one time.

Micronit uses this as a hint for detection (`decision.triage`). The effect on the Martian suite is not measured yet.

## Results: Martian suite

Model: `gemini-3.5-flash-lite` for detection and verification, `gemini-decision-1` as the first check.

| Run | Candidates | Findings | Precision | Recall | F1 | Median time | Tokens per PR | Calls per PR |
|---|---|---|---|---|---|---|---|---|
| 1. One detection request for each PR | 18 | 10 | 0.90 | 0.04 | 0.08 | 14 s | 26,658 | 1.9 |
| 2. Requests of 12,000 tokens, detection prompt changed | 49 | 31 | 0.58 | 0.10 | 0.17 | 13 s | 31,547 | 4.6 |

A third run used `qwen3:8b` on a laptop for detection and verification, on the first 10 pull requests. The decision model was the gate and the judge. The result: 2 candidates, 1 finding, 0 known defects found. The median time was 473 seconds, and 3 of the 10 runs did not finish. A model of this size is not sufficient for real pull requests.

### After the coverage corrections (2026-12-08)

These runs use the corrected pipeline: large diffs are divided and reviewed in full, changes that only remove lines are reviewed, and a reply that is not valid does not count as a review. The judge is the decision model. The daily quota stopped each run early, thus the samples are small. Do not compare them with the runs above.

| Model | Pull requests | Known defects | Found | Findings | Correct findings |
|---|---|---|---|---|---|
| `openai/gpt-oss-120b` (Groq), before the corrections | 3 with most of the diff reviewed | 11 | 3 | 11 | 9 (6 were the same defect at different lines) |
| `qwen/qwen3.8-27b` (Groq), after the corrections | 3 (2 not complete) | 11 | 3 | 9 | 7 |

On the one pull request that finished, 2 of 4 known defects were detected, 1 passed the decision gate, and 1 was published.

The runner can continue a run on the subsequent day (`--resume`). A full run on a strong model needs approximately one week of free quota.

For reference, the F1 values that the benchmark data gives for other tools are: Qodo 0.64, Cubic 0.62, Augment 0.62, Greptile 0.52, Cursor Bugbot 0.51, GitHub Copilot 0.50, Claude Code 0.49, CodeRabbit 0.44. These tools use paid frontier models.

**Conclusion.** With the lite model, Micronit posts few comments and most of them are correct. It finds a small part of the defects in large real pull requests. It does not find as many defects as the paid tools.

## Decision model alone on real pull requests (development split)

Question: can a probability from the decision model select the parts of a diff that a generative model must read, with less loss than simpler selection methods?

Method (`bench/decision-eval.ts`, `bench/decision-analysis.ts`):

- `bench/split.ts` holds out a fixed 30% of the 50 Martian pull requests (by a hash of the URL). All numbers below are from the other 37. The held-out part has not been used.
- Each diff is cut into parts of 2,500 tokens or less: 489 parts, 322,994 diff tokens.
- Detection: one Decisions API request for each part, with the four general questions and those of the 16 specific hypotheses (`bench/hypotheses.ts`) whose static test matches the part. The request does not contain a known defect.
- Evaluation only: the decision model finds the part that holds each known defect (115 of 120 found a part) and names the hypotheses that describe it. **These labels come from the same model that does detection, and an independent check is not complete.** Read the numbers as provisional.
- Intervals are 95%, from 2,000 bootstrap samples of pull requests.

Recall of located defects when the generative model can read a fixed share of the tokens of each pull request:

| Parts ranked by | 10% | 20% | 30% | 50% | 80% |
|---|---|---|---|---|---|
| Decision: general + specific | 45% | 55% | 67% [59, 76] | 79% | 96% |
| Decision: 4 general questions | 45% | 58% | 64% [56, 73] | 77% | 96% |
| Decision: selected specific hypotheses | 43% | 54% | 64% [56, 72] | 81% | 97% |
| Static: number of risk patterns | 37% | 40% | 51% [42, 61] | 63% | 86% |
| Smallest part first | 23% | 33% | 49% [36, 62] | 70% | 97% |
| Largest part first | 23% | 27% | 32% [23, 42] | 52% | 79% |
| Random | 22% | 32% | 41% [32, 51] | 59% | 87% |

- The decision ranking is better than random and than largest-first at all budgets, and better than the static risk-pattern count from 20% (difference at 30%: 7 to 25 points). The intervals of these differences do not include 0.
- The specific hypotheses give no measured advantage over the four general questions: the interval of the difference includes 0 at all budgets.

Skip by threshold (highest probability of a part):

| Threshold | Parts sent on | Generative tokens not sent | Recall of located defects |
|---|---|---|---|
| 0.10 | 462 of 489 | 2% | 100% |
| 0.15 | 394 | 14% | 97% [94, 100] |
| 0.20 | 314 | 29% | 90% [84, 96] |
| 0.30 | 192 | 55% | 74% [64, 83] |
| 0.50 | 84 | 82% | 45% [33, 57] |

- **In tokens, the screen costs more than it saves.** The decision model reads each part and its questions, which is 207% of the diff tokens. The saving is in generative requests and in the daily quota of a strong model, not in the total number of tokens.
- Hypothesis stages: the static test let the correct hypothesis be asked for 92% [87, 97] of the defects. Given that, the classifier gave it 0.2 or more for 80% and 0.3 or more for 55%. End to end: 74% and 51%.
- Calibration: the share of parts that hold a defect increases with the score (7% at 0.1 to 0.2, 24% at 0.3 to 0.5, 57% at 0.7 to 0.9), but the scores are low: most parts that hold a defect get less than 0.5.
- Median latency of a decision request: 248 ms (90th percentile 331 ms).

More passes on the same parts (`bench/decision-extra.ts`):

- All 16 hypotheses on all parts (7,824 questions, not 2,662) gave no measured advantage. At a 30% budget: 67% [57, 77], against 64% for the four general questions. The interval of the difference includes 0 at all budgets but one (40%: 0 to 14 points).
- A hypothesis got the same score when it was asked with 5 other questions and with 15. Thus the questions in one request do not change each other.
- Opposite questions ("is the code free of ...") do not help the ranking. A part with a large difference between a question and its opposite holds a defect more frequently (3% of the most consistent parts, 31% at 0.2 to 0.35), but the ranking with this signal was not better at any budget.
- In requests: a threshold of 0.15 removes 19% of the generative requests and keeps 97% of the located defects. A threshold of 0.2 removes 36% and keeps 90%.

Independent check of the labels (`bench/decision-validate.ts`):

- A second model (`nemotron-3-ultra-550b-a55b`) answered for 64 of the 115 located defects; the other requests reached the output limit. It said that the defect is in the assigned part for 64 of 64, and in a random other part of the same pull request for 3 of 63.
- A lexical check on 107 defects: the assigned part contains a mean of 72% of the code names in the defect text, a random other part 11%. The assigned part was higher for 92 defects and lower for 2.
- The hypothesis labels agree less: the first label from the decision model is in the set from the second model for 50 of 62 defects (mean Jaccard 0.54). Read the hypothesis-stage numbers with this in mind.

Compare runs with `node --experimental-strip-types bench/compare.ts <baseline> <label> ...`. It uses only the pull requests that all runs have, and gives 95% intervals from a paired bootstrap of pull requests.

### Configuration frozen before the held-out measurement (2026-12-08)

These choices come from the development split only. They were written here before the first held-out run.

- Score of a part: the highest probability of the four general questions. The specific hypotheses are not used, because they gave no measured advantage and cost more questions.
- Use: the score sets the order in which a strong model reads the parts. It does not remove parts: `decision.skip_below` stays 0 by default.
- Primary comparison: recall of located defects at a 30% token budget, decision ranking against random selection and against the static risk-pattern count. Budgets of 10%, 20% and 50% are secondary.
- Thresholds to report for the skip experiment: 0.15 and 0.2.
- The held-out split is measured one time with these choices. No choice changes after that because of its result.

### Held-out result (measured one time, 2026-12-08)

13 pull requests, 217 parts, 129,017 diff tokens, 53 known defects, 52 located. Same method as the development split. The labels come from the decision model and were not checked by a second model on this split.

Recall of located defects when the generative model can read a fixed share of the tokens of each pull request:

| Parts ranked by | 10% | 20% | 30% | 50% | 80% |
|---|---|---|---|---|---|
| Decision: 4 general questions (frozen) | 48% | 60% | 73% [57, 87] | 88% | 96% |
| Static: number of risk patterns | 35% | 42% | 54% [38, 69] | 69% | 88% |
| Smallest part first | 13% | 29% | 40% [25, 55] | 62% | 87% |
| Largest part first | 27% | 31% | 35% [21, 51] | 56% | 79% |
| Random | 17% | 27% | 36% [21, 54] | 56% | 87% |

Primary comparison, at a 30% budget (difference in recall, 95% interval):

- Against random selection: 15 to 57 points. The advantage is confirmed.
- Against the static risk-pattern count: -2 to 42 points. The interval includes 0. On 13 pull requests the advantage over static patterns is not confirmed. On the development split the same difference was 3 to 24 points.
- Against smallest-first and largest-first: 12 to 52 points and 19 to 59 points.

Skip by threshold, with the frozen score (four general questions):

| Threshold | Split | Generative tokens not sent | Recall of located defects |
|---|---|---|---|
| 0.15 | development | 35% | 87% [79, 94] |
| 0.15 | held-out | 45% | 87% [73, 96] |
| 0.2 | development | 48% | 83% [73, 91] |
| 0.2 | held-out | 58% | 81% [65, 93] |

The development table above (97% at 0.15) used the highest of the general and specific questions. With the frozen four-question score, a threshold of 0.15 loses about 13% of the located defects on the two splits. Thus a skip threshold is not a default.

Conclusion for this step: the decision score is a better order for a limited generative budget than random selection or part size, on data that was not used for the choices. It is not shown to be better than a count of static risk patterns on the held-out data, and it is not safe as a filter.

Not done yet: the generative comparison (recall mode, two passes) on the development pull requests.

## Detection settings on real pull requests (development split, 2026-12-08)

Four configurations reviewed the same 10 pull requests from the development split. These pull requests have 31 known defects. The only service was NVIDIA, and the strong model for detection was Nemotron. A decision model compared each finding with the known defects. The held-out split was not used.

| Configuration | Settings | Caught | Recall | Findings | Precision | F1 | Completion | Median s/PR | Generative tokens |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline | Defaults | 14 | 45.2% | 37 | 56.8% | 50.3% | 100% | 594 | 1.00x |
| Recall mode | `detect_mode: recall` | 16 | 51.6% | 49 | 53.1% | 52.3% | 100% | 450 | 0.99x |
| Two passes | Recall mode, `detect_passes: 2`, and `detect_pass_context: mixed` | 14 | 45.2% | 40 | 57.5% | 50.6% | 90% | 522 | 1.31x |
| Two models | Two passes, `detect_pass_models: different`, and Kimi as the second model | 15 | 48.4% | 48 | 56.3% | 52.0% | 90% | 808 | 1.59x |

Difference from the baseline in percentage points, with a 95% interval (paired bootstrap over the pull requests, 2,000 samples):

| Configuration | Recall | Precision | F1 |
|---|---:|---:|---:|
| Recall mode | +6.5 [-6.3, +18.8] | -3.7 [-17.3, +8.6] | +2.0 [-8.0, +13.6] |
| Two passes | +0.0 [-19.4, +23.3] | +0.7 [-14.9, +20.7] | +0.3 [-16.4, +21.0] |
| Two models | +3.2 [-20.6, +30.4] | -0.5 [-19.6, +18.9] | +1.7 [-18.1, +24.2] |

What the results show:

- All intervals include zero. With 10 pull requests, the benchmark cannot show that one configuration is better than the baseline.
- Two passes and two models used 1.31 and 1.59 times the tokens of the baseline. Each of them did not complete one review in ten, and each of them needed more than one attempt to get 10 results. The second model, Kimi, frequently gave `503` replies or no reply in the time limit.
- Recall mode caught 2 more defects for the same number of tokens and gave 12 more findings. The difference is not confirmed.

Decision: the defaults do not change. `detect_passes` stays at 1 and `detect_mode` stays at `balanced`. The other settings stay as experiments.

Limits: 10 pull requests from one split, one run for each configuration, and a model decided which findings agree with the known defects. In a check by hand of 3 findings that the judge counted as false on one pull request, 2 were real defects. Thus the precision in the table is possibly too low.

### Recall mode on 20 pull requests (2026-12-09)

The baseline and recall mode then reviewed 10 more pull requests from the development split, for a total of 20 pull requests with 60 known defects.

| Configuration | Caught | Recall | Findings | Precision | F1 | Completion | Median s/PR | Generative tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline | 24 | 40.0% | 72 | 50.0% | 44.4% | 95% | 345 | 1.00x |
| Recall mode | 25 | 41.7% | 83 | 48.2% | 44.7% | 90% | 424 | 1.04x |

Difference from the baseline: recall +1.7 [-8.0, +11.9], precision -1.8 [-12.4, +8.6], F1 +0.2 [-8.4, +9.4] percentage points.

Recall mode gives no improvement that the benchmark can measure. The apparent gain on the first 10 pull requests (+6.5 points) did not continue. `detect_mode` stays at `balanced`.

### Skipping parts with a low decision score (2026-12-09)

One run reviewed the first 10 pull requests with `decision.skip_below: 0.15`, the threshold that was frozen before the held-out measurement.

| Configuration | Caught | Recall | Findings | Precision | Median s/PR | Generative tokens |
|---|---:|---:|---:|---:|---:|---:|
| Baseline | 14 | 45.2% | 37 | 56.8% | 594 | 1.00x |
| Skip below 0.15 | 12 | 38.7% | 29 | 72.4% | 335 | 0.85x |

Difference from the baseline: recall -6.5 [-33.3, +18.8], precision +15.7 [-7.4, +31.8] percentage points.

- The threshold skipped 2 of 21 parts. These pull requests were selected because they contain defects, so few parts have a low score.
- Two skipped parts cannot cause 8 fewer findings. Most of the difference is the variation between two runs of the same reviewer. On 10 pull requests, this variation is approximately 2 defects.
- The baseline ran before the change that puts a service with a recent failure after the other services. The run with the threshold ran after it. Thus the time difference does not come from the threshold only.

`decision.skip_below` stays off. Its use is to save requests on pull requests with no defect, and this sample has none.

### Where the reviewer loses defects (2026-12-09)

The 20 baseline reviews show the step at which each of the 60 known defects was lost.

| Step | Known defects that remain |
|---|---:|
| In the 20 pull requests | 60 |
| Raised by detection | 27 |
| Passed the decision gate | 25 |
| Published after verification | 24 |

Detection loses 33 of the 36 defects that the reviewer does not report. The gate and the verification step lose 3. Recall mode raised 28. Thus work on the gate or on verification cannot increase recall much. Detection is the step to improve.

Recall for each severity of the known defect (baseline, published findings):

| Severity in the benchmark | Reported | Recall |
|---|---:|---:|
| Critical | 3 of 3 | 100% |
| High | 8 of 16 | 50% |
| Medium | 8 of 24 | 33% |
| Low | 5 of 17 | 29% |

For critical and high defects together, the recall is 11 of 19 (58%). Some of the low defects that the reviewer did not report are items that it does not report by design: a typographical error in a name, a redundant operator, and a missing changelog entry.

27 defects were raised by neither the baseline nor recall mode: 4 high, 13 medium, and 10 low. Many of them are one-line errors in large pull requests, for example a check that treats 0 as absent and a wrong key name. The largest pull request (approximately 200,000 input tokens, 6 known defects) had 1 defect raised. The next section gives the measurement with smaller detection requests.

### Smaller detection requests (2026-12-09)

One run reviewed the same 20 pull requests with `review.detect_chunk_tokens: 6000`, half of the default value.

| Configuration | Caught | Recall | Findings | Precision | Complete reviews | Median s/PR | Generative requests | Generative tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline (12,000) | 24 | 40.0% | 72 | 50.0% | 19 of 20 | 345 | 202 | 1.00x |
| 6,000 | 20 | 33.3% | 50 | 58.0% | 14 of 20 | 343 | 219 | 0.90x |

Difference from the baseline: recall -6.7 [-19.6, +6.3], precision +8.0 [-8.2, +23.0] percentage points.

- Detection raised 22 of the 60 known defects. The baseline raised 27. Smaller requests did not find the one-line defects that the baseline did not find.
- Smaller requests make more requests, and each request can use its full output allowance. 6 reviews stopped at the default limit of 40 requests or 40,000 output tokens. The baseline had 1 such review.
- The intervals include zero. The result does not show that smaller requests are worse. It shows no improvement, and it shows more incomplete reviews with the default limits.

`review.detect_chunk_tokens` stays at 12,000.

### Review with and without the decision model (2026-12-09)

One run reviewed the same 20 pull requests with `decision.enabled: false`. The limits for requests and tokens were the same as for the baseline. Without the decision model, a generative model does all of the verification, and no gate drops a candidate before verification.

| Configuration | Caught | Recall | Findings | Precision | Complete reviews | Generative requests | Decision requests | Generative tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| With the decision model (baseline) | 24 | 40.0% | 72 | 50.0% | 19 of 20 | 202 | 151 | 1.00x |
| Without the decision model | 21 | 35.0% | 67 | 50.7% | 18 of 20 | 223 | 0 | 1.08x |

Difference from the baseline: recall -5.0 [-12.2, +2.3], precision +0.7 [-8.1, +11.3] percentage points.

- The intervals include zero. On this sample, the decision model gives no confirmed increase in recall or in precision.
- Without the decision model, the generative verifier dropped 9 true candidates. With it, the gate and the verifier dropped 6.
- Without the decision model, the reviewer used 21 more generative requests (10%) and 8% more generative tokens. The 151 decision requests are short and have no generated text.
- The times of the two runs are not comparable. The computer went to sleep during the second run.

The decision model stays on. It does not make the reviews worse, and it moves a part of the work from generative requests to short decision requests. The data do not show that it makes the reviews better.

### Review with and without codebase context (2026-12-09)

One run reviewed the same 20 pull requests with `--no-context`. In this run, a detection request has the diff only. The verifier can still ask for code (61 lookups, and 63 in the baseline).

| Configuration | Caught | Recall | Findings | Precision | Complete reviews | Candidates | Generative requests | Generative tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| With context (baseline) | 24 | 40.0% | 72 | 50.0% | 19 of 20 | 110 | 202 | 1.00x |
| Without context | 19 | 31.7% | 53 | 60.4% | 19 of 20 | 89 | 170 | 0.65x |

Difference from the baseline: recall -8.3 [-23.7, +7.7], precision +10.4 [-9.0, +29.5] percentage points.

- With context, detection raised 27 of the 60 known defects. Without context, it raised 21.
- With context, detection raised more candidates (110 and 89), and more of them were false. Context costs 35% of the generative tokens.
- The intervals include zero. On 20 pull requests, the data do not confirm that context increases recall. The direction agrees with the purpose of context: more defects found for more tokens.

Context stays on. A user who wants fewer tokens and fewer comments can set `context.enabled: false`.

### The defects that the reviewer reported (2026-12-09)

In the 20 baseline reviews, 36 published findings agreed with a known defect. A generative model raised all 36. No static rule raised one. The categories were: logic 23, regression 5, concurrency 4, performance 2, security 1, and data integrity 1.

Examples:

| Pull request | Finding |
|---|---|
| `grafana/grafana#103633` | A collision of keys in the denial cache lets one resource use the authorization result of a different resource. |
| `grafana/grafana#103633` | The denial cache is not cleared when a permission is granted, so a permitted user gets a denial. |
| `calcom/cal.com#10967` | The signature of `createEvent` in the calendar interface changed, but the implementations did not. |
| `calcom/cal.com#8087` | A `forEach` with an asynchronous callback does not wait for the deletions. |
| `discourse-graphite#3` | A race condition in `BlockedEmail.should_block?` loses updates to `match_count`. |
| `discourse-graphite#3` | The lookup of blocked email addresses is case-sensitive. |
| `sentry-greptile#3` | The cache key uses a Python hash that is different in each worker process, so workers do not share cache entries. |
| `keycloak/keycloak#32918` | The cached and uncached paths of `getForLogin` return different model types. |
| `getsentry/sentry#93824` | A restart of a shard does not stop the old process. |

These defects need the meaning of the code. A linter does not report them.

### Other free models for detection (2026-12-09)

Two more models from the free NVIDIA catalog were tried as the review model, because the settings above gave no improvement with Nemotron.

| Model | Result |
|---|---|
| `mistralai/mistral-large-4-1t-a52b` | A request with a 39-token prompt took 78 seconds and used its 200 output tokens on reasoning. In a review of real pull requests, each detection request stopped at the time limit of approximately 10 minutes. No pull request was completed. |
| `z-ai/glm-5.3-flash` | A request with a 39-token prompt gave no reply in 90 seconds. |

Neither model is usable for review on the free endpoint. Nemotron stays the review model for NVIDIA. A stronger detection model is available only from a paid provider, and that measurement is not done (see "Not measured").

## What the results changed

| Measurement | Change |
|---|---|
| The local model accepted all 9 candidates in verification, 2 of them false. | Added the decision model as the first check. The gate is 0.30. |
| A reasoning model used its full output allowance and returned no answer in 9 of 18 runs. | Micronit tries again one time with twice the allowance. Default allowances are larger. |
| Two `503` replies stopped a run. | Overload errors now cause a wait of 3, 6, 12, and 24 seconds. A provider stops after 5 failures. |
| The free tier permits 20 requests each day for each strong Gemini model. | Each provider can have a sequence of models. A model with no daily quota left is not used again in the run. The strong model does detection only. |
| Overloaded models did not answer in 60 seconds, and each run lost minutes. | One timeout stops a model if a different model is available. |
| One request for a full large PR gave 0.36 candidates for each PR. | Detection requests have a maximum size (`review.detect_chunk_tokens`). Recall went from 0.04 to 0.10. |
| Verification dropped 5 true candidates in run 2. Two replies were not valid JSON. | If the verifier gives no valid reply, a decision score of 0.90 or more keeps the finding. |

## Not measured

- The Budget and Quality profiles with paid models. This measurement needs an OpenRouter key.
- A full Martian run with a strong model. The free quota of 20 requests each day is not sufficient for 50 pull requests in one day. Use `--limit` to run a part of the suite.
- Three detection passes (`review.detect_passes: 3`). The run stopped when the daily quota of the lite model was used. The default stays at 1.
- The effect of verifier lookups on the Martian suite (`--lookup-rounds 0`).
