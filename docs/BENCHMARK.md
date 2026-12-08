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

- A full Martian run with a strong model. The free quota of 20 requests each day is not sufficient for 50 pull requests in one day. Use `--limit` to run a part of the suite.
- Three detection passes (`review.detect_passes: 3`). The run stopped when the daily quota of the lite model was used. The default stays at 1.
- The effect of codebase context and of verifier lookups on the Martian suite (`--no-context`, `--lookup-rounds 0`).
