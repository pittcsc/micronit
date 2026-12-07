import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDiff } from "../src/diff.ts";
import { diagramLabel, formatWalkthrough, parseWalkthrough, renderDiagram } from "../src/walkthrough.ts";

const files = parseDiff(`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n x\n+y\n`);

test("renders a sequence diagram from structured steps", () => {
  const out = renderDiagram({
    participants: [{ id: "dev", label: "Developer" }, { id: "gh", label: "GitHub" }, { id: "bot", label: "Review Bot" }],
    steps: [
      { type: "message", from: "dev", to: "gh", text: "Open PR touching public/_redirects" },
      { type: "message", from: "gh", to: "bot", text: "Label added → invoke review" },
      { type: "message", from: "bot", to: "gh", text: "Post review on PR", reply: true },
      { type: "note", over: ["dev", "bot"], text: "For any other PR" },
      { type: "message", from: "dev", to: "nobody", text: "dropped: unknown participant" },
    ],
  })!;
  assert.equal(
    out,
    ["sequenceDiagram", "  participant P1 as Developer", "  participant P2 as GitHub", "  participant P3 as Review Bot", "  P1->>P2: Open PR touching public/_redirects", "  P2->>P3: Label added → invoke review", "  P3-->>P2: Post review on PR", "  Note over P1,P3: For any other PR"].join("\n"),
  );
});

test("labels cannot carry Mermaid directives, HTML, links or line breaks", () => {
  const hostile = 'ok<br/><img src=x onerror=1>\nclick P1 href "https://evil.example" %%{init: {"theme":"x"}}%% ; end `x` #35; ```';
  const label = diagramLabel(hostile, 200);
  for (const bad of ["<", ">", "\n", '"', ";", "%", "`", "#", "{", "}", ":"]) assert.ok(!label.includes(bad), `${bad} in ${label}`);
  assert.ok(!/\bend\b/.test(label));

  const out = renderDiagram({ participants: ["A", "B\nclick A href x"], steps: [{ from: "A", to: "B\nclick A href x", text: hostile }, { from: "B\nclick A href x", to: "A", text: "fine" }] })!;
  // Every line is one of the three statement forms this module emits.
  for (const line of out.split("\n").slice(1)) assert.match(line, /^  (participant P\d as [^:;<>"`#%{}]+|P\d-?->>P\d: [^:;<>"`#%{}]+|Note over P\d(,P\d)?: [^:;<>"`#%{}]+)$/);
});

test("no diagram without two participants and two messages", () => {
  assert.equal(renderDiagram(null), undefined);
  assert.equal(renderDiagram({ participants: ["A"], steps: [] }), undefined);
  assert.equal(renderDiagram({ participants: ["A", "B"], steps: [{ from: "A", to: "B", text: "one" }] }), undefined);
  assert.equal(renderDiagram({ participants: "A", steps: "B" }), undefined);
});

test("the change table lists only real files and cannot break out of its cell", () => {
  const w = parseWalkthrough(
    JSON.stringify({ files: [
      { path: "src/a.ts", summary: "Adds y | injected cell\n| new | row | @octocat <b>x</b> [l](https://evil.example)" },
      { path: "src/a.ts", summary: "duplicate" },
      { path: "../../etc/passwd", summary: "not in the pull request" },
    ], diagram: null }),
    files,
  )!;
  assert.deepEqual(w.files.map((f) => f.path), ["src/a.ts"]);
  const s = w.files[0]!.summary;
  assert.ok(!s.includes("|") && !s.includes("\n") && !s.includes("<b>") && !s.includes("](") && !s.includes("@octocat"), s);
  const md = formatWalkthrough(w).join("\n");
  assert.match(md, /<details><summary><b>Changes<\/b><\/summary>/);
  assert.ok(!md.includes("mermaid"));
  assert.equal(parseWalkthrough("not json", files), undefined);
  assert.deepEqual(formatWalkthrough(undefined), []);
});
