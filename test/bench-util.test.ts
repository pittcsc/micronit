import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOverrides, pairedBootstrap, parseSetValue, pooled, setPath, type ScoredCase } from "../bench/util.ts";

test("parseSetValue reads JSON and falls back to the string", () => {
  assert.equal(parseSetValue("2"), 2);
  assert.equal(parseSetValue("0.15"), 0.15);
  assert.equal(parseSetValue("false"), false);
  assert.equal(parseSetValue("recall"), "recall");
  assert.deepEqual(parseSetValue('["a","b"]'), ["a", "b"]);
});

test("setPath sets nested fields and reports unknown keys", () => {
  const cfg = { detectPasses: 1, decision: { skipBelow: 0 } };
  assert.equal(setPath(cfg, "detectPasses", 2), true);
  assert.equal(setPath(cfg, "decision.skipBelow", 0.15), true);
  assert.equal(setPath(cfg, "detectMode", "recall"), false);
  assert.equal(setPath(cfg, "extra.deep", 1), false);
  assert.deepEqual(cfg, { detectPasses: 2, decision: { skipBelow: 0.15 }, detectMode: "recall", extra: { deep: 1 } });
  assert.throws(() => setPath(cfg, "detectPasses.x", 1), /not an object/);
  assert.throws(() => setPath(cfg, "__proto__.x", 1), /invalid path/);
});

test("applyOverrides warns on unknown keys, sets them anyway and returns what it applied", () => {
  const cfg = { detectPasses: 1, decision: { skipBelow: 0 } };
  const warnings: string[] = [];
  const applied = applyOverrides(cfg, ["detectPasses=2", "decision.skipBelow=0.15", "detectMode=recall", "note=a=b"], (m) => warnings.push(m));
  assert.deepEqual(applied, { detectPasses: 2, "decision.skipBelow": 0.15, detectMode: "recall", note: "a=b" });
  assert.deepEqual(cfg, { detectPasses: 2, decision: { skipBelow: 0.15 }, detectMode: "recall", note: "a=b" });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /detectMode/);
  assert.throws(() => applyOverrides(cfg, ["detectPasses"]), /key=value/);
});

const pr = (golden: number, caught: number, right: number, wrong: number): ScoredCase => ({
  golden,
  caught,
  findings: [...Array<boolean>(right).fill(true), ...Array<boolean>(wrong).fill(false)].map((matched) => ({ matched })),
});

test("pooled sums over the cases before it divides", () => {
  const p = pooled([pr(3, 1, 1, 1), pr(1, 1, 1, 0)]);
  assert.equal(p.recall, 0.5);
  assert.equal(p.precision, 2 / 3);
  assert.ok(Math.abs(p.f1 - 4 / 7) < 1e-12);
  assert.deepEqual(pooled([]), { golden: 0, caught: 0, findings: 0, truePositives: 0, precision: 1, recall: 1, f1: 1 });
});

test("pairedBootstrap is reproducible and its interval follows the paired difference", () => {
  const base = [pr(2, 1, 1, 1), pr(2, 0, 0, 1), pr(2, 1, 1, 0), pr(2, 0, 0, 2)];
  const same = pairedBootstrap(base, base, { samples: 200, seed: 7 });
  for (const k of ["recall", "precision", "f1"] as const) assert.deepEqual(same[k], { diff: 0, low: 0, high: 0 });

  // One more defect caught in every pull request: the recall difference is +0.5 on each resample.
  const better = base.map((c) => pr(c.golden, c.caught + 1, c.findings.filter((f) => f.matched).length + 1, c.findings.filter((f) => !f.matched).length));
  const d = pairedBootstrap(base, better, { samples: 200, seed: 7 });
  assert.deepEqual(d.recall, { diff: 0.5, low: 0.5, high: 0.5 });
  assert.ok(d.precision.low <= d.precision.diff && d.precision.diff <= d.precision.high);
  assert.ok(d.precision.low > 0);
  assert.deepEqual(pairedBootstrap(base, better, { samples: 200, seed: 7 }), d);
  assert.notDeepEqual(pairedBootstrap(base, better, { samples: 200, seed: 8 }).precision, d.precision);
  assert.throws(() => pairedBootstrap(base, base.slice(1)), /same cases/);
});
