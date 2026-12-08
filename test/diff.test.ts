import assert from "node:assert/strict";
import { test } from "node:test";
import { addedLines, commentableLines, parseDiff, renderFileDiff } from "../src/diff.ts";
import { Repo } from "../src/git.ts";
import { makeRepo } from "./helpers.ts";

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@ function top() {
 one
-two
+TWO
+two and a half
 three

@@ -10,2 +11,3 @@
 ten
+--- not a header
 eleven
diff --git a/old.txt b/new.txt
similarity index 90%
rename from old.txt
rename to new.txt
--- a/old.txt
+++ b/new.txt
@@ -1 +1 @@
-x
+y
\\ No newline at end of file
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/img.png b/img.png
new file mode 100644
Binary files /dev/null and b/img.png differ
`;

test("parses hunks with correct line numbers", () => {
  const files = parseDiff(SAMPLE);
  assert.deepEqual(files.map((f) => [f.path, f.status]), [["src/a.ts", "modified"], ["new.txt", "renamed"], ["gone.txt", "deleted"], ["img.png", "added"]]);
  const a = files[0]!;
  assert.equal(a.additions, 3);
  assert.equal(a.deletions, 1);
  assert.deepEqual([...addedLines(a)], [2, 3, 12]);
  assert.deepEqual([...commentableLines(a)].sort((x, y) => x - y), [1, 2, 3, 4, 5, 11, 12, 13]);
  // A "+--- " line inside a hunk is content, not a file header.
  assert.equal(a.hunks[1]!.lines[1]!.text, "--- not a header");
  assert.equal(files[1]!.oldPath, "old.txt");
  assert.equal(files[3]!.binary, true);
});

test("renders numbered new-side lines and unnumbered removals", () => {
  const out = renderFileDiff(parseDiff(SAMPLE)[0]!);
  assert.match(out, /^    2 \+ TWO$/m);
  assert.match(out, /^      - two$/m);
  assert.match(out, /^   11   ten$/m);
});

test("matches real git output, including quoted paths", async () => {
  const { dir, shas } = makeRepo([{ "a b.txt": "1\n2\n3\n", "café.txt": "x\n" }, { "a b.txt": "1\n2\nthree\n4\n", "café.txt": "y\n" }]);
  const files = parseDiff(await new Repo(dir).diff(shas[0]!, shas[1]!));
  assert.deepEqual(files.map((f) => f.path).sort(), ["a b.txt", "café.txt"]);
  assert.deepEqual([...addedLines(files.find((f) => f.path === "a b.txt")!)], [3, 4]);
});

test("a large file diff is divided into pieces that together hold every line once", async () => {
  const { splitFile, renderFileDiff, estimateTokens } = await import("../src/diff.ts");
  const body = Array.from({ length: 400 }, (_, i) => `+  const value_${i} = compute(${i});`).join("\n");
  const diff = `diff --git a/big.ts b/big.ts\nnew file mode 100644\n--- /dev/null\n+++ b/big.ts\n@@ -0,0 +1,400 @@\n${body}\n`;
  const file = parseDiff(diff)[0]!;
  const pieces = splitFile(file, 800);
  assert.ok(pieces.length >= 4);
  for (const p of pieces) assert.ok(estimateTokens(renderFileDiff(p)) <= 800);
  const lines = pieces.flatMap((p) => p.hunks.flatMap((h) => h.lines.map((l) => l.newLine)));
  assert.deepEqual(lines, Array.from({ length: 400 }, (_, i) => i + 1));
  assert.equal(pieces.reduce((n, p) => n + p.additions, 0), 400);
  // A small file stays in one piece, unchanged.
  assert.deepEqual(splitFile(file, 100_000), [file]);
});
