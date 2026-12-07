# Micronit build plan

Goal: open-source PR reviewer, GitHub Actions only, $0 normal operation.

## Decisions
- TypeScript, bundled with esbuild to `dist/` (JS action, no install step for users).
- One runtime dependency (`yaml`), bundled. Everything else is Node built-ins.
- All providers go through one OpenAI-compatible chat client with presets and a fallback router.
- Context retrieval is git + regex symbol index (no vector DB) unless the benchmark shows a gap.
- PR content is data only: fetched with git, never executed. Config is read from the base branch.

## Steps
- [ ] Research: OSS reviewers (PR-Agent etc.), free LLM tiers (background agents)
- [ ] Core: diff parsing, line mapping, git helpers
- [ ] Config: `.micronit.yml` from the base ref, validated, with defaults
- [ ] Static analysis: built-in deterministic checks on added lines
- [ ] Context retrieval: enclosing scopes, definitions, callers, tests, schemas
- [ ] LLM layer: providers, fallback, rate limiting, token budget
- [ ] Pipeline: detect -> validate -> dedupe -> verify -> rank
- [ ] GitHub: inline review, summary comment, dedupe across commits, resolve outdated threads
- [ ] Prompt-injection and secret-handling defences, with tests
- [ ] Action entry + CLI + workflow template
- [ ] Unit tests, end-to-end test on a real PR
- [ ] Benchmark: dataset of known-bug and clean PRs; precision, recall, FP rate, latency, tokens, cost
- [ ] Iterate on measured results
- [ ] Docs: install, configuration, security model, benchmark results

## Review
(filled in when the work lands)
