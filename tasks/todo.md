# Micronit build plan

Goal: open-source PR reviewer, GitHub Actions only, $0 normal operation.

## Decisions
- TypeScript, bundled with esbuild to `dist/` (JS action, no install step for users).
- One runtime dependency (`yaml`), bundled. Everything else is Node built-ins.
- All providers go through one OpenAI-compatible chat client with presets and a fallback router.
- Context retrieval is git + regex symbol index (no vector DB) unless the benchmark shows a gap.
- PR content is data only: fetched with git, never executed. Config is read from the base branch.

## Steps
- [x] Research: OSS reviewers (PR-Agent etc.), free LLM tiers (background agents)
- [x] Core: diff parsing, line mapping, git helpers
- [x] Config: `.micronit.yml` from the base ref, validated, with defaults
- [x] Static analysis: built-in deterministic checks on added lines
- [x] Context retrieval: enclosing scopes, definitions, callers, tests, schemas
- [x] LLM layer: providers, fallback, rate limiting, token budget
- [x] Pipeline: detect -> validate -> dedupe -> verify -> rank
- [x] GitHub: inline review, summary comment, dedupe across commits, resolve outdated threads
- [x] Prompt-injection and secret-handling defences, with tests
- [x] Action entry + CLI + workflow template
- [x] Unit tests, end-to-end test on a real PR
- [x] Benchmark: dataset of known-bug and clean PRs; precision, recall, FP rate, latency, tokens, cost
- [x] Iterate on measured results
- [x] Docs: install, configuration, security model, benchmark results

## Review
(filled in when the work lands)

## Review (2026-12-07)

- All items are done. Results are in `docs/BENCHMARK.md`.
- Live: `pittcsc/micronit` PR #1 (closed) showed inline comments, the summary table, the sequence diagram, and thread resolution.
- Rollout: `pittcsc/pittcsc-website` PR #257 and `pittcsc/pittcs-wiki` PR #83, pinned to `3b0acd7`.

Open:

- Run the Martian suite with a strong model (`--limit`, 20 free requests each day for each model).
- Measure `detect_passes: 3`, `--no-context`, and `--lookup-rounds 0` on the Martian suite.
- The free `gemini-3.8-flash` and `gemini-3.6-flash` models frequently do not answer in 60 seconds. Each costs one timeout per run.
