import type { DiffFile, DiffLine, Hunk } from "./types.ts";

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Git quotes paths that contain special characters: "a/caf\303\251.txt". */
function unquotePath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const inner = raw.slice(1, raw.endsWith('"') ? -1 : undefined);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = inner[++i] ?? "";
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(inner[i + 1] ?? "")) oct += inner[++i];
      bytes.push(parseInt(oct, 8));
    } else {
      const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
      for (const b of Buffer.from(map[next] ?? next, "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripPrefix(p: string): string | undefined {
  const path = unquotePath(p.trim());
  if (path === "/dev/null") return undefined;
  return path.replace(/^[ab]\//, "");
}

/** Parses `git diff` unified output. Tolerates unknown header lines. */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: Hunk | undefined;
  let oldNo = 0;
  let newNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of text.split("\n")) {
    const inHunk = hunk !== undefined && (oldLeft > 0 || newLeft > 0);

    if (!inHunk && line.startsWith("diff --git ")) {
      file = { path: "", status: "modified", binary: false, hunks: [], additions: 0, deletions: 0 };
      // Fallback path for diffs with no ---/+++ lines (mode changes, binary, pure renames).
      const m = /^diff --git (?:"a\/.*?"|a\/.*?) ("b\/.*"|b\/.*)$/.exec(line);
      if (m) file.path = stripPrefix(m[1]!) ?? "";
      files.push(file);
      hunk = undefined;
      continue;
    }
    if (!file) continue;

    if (!inHunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = unquotePath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) file.path = unquotePath(line.slice("rename to ".length));
      else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) file.binary = true;
      else if (line.startsWith("--- ")) {
        const p = stripPrefix(line.slice(4));
        if (p && file.status !== "renamed") file.oldPath = p;
      } else if (line.startsWith("+++ ")) {
        const p = stripPrefix(line.slice(4));
        if (p) file.path = p;
        else if (file.oldPath) file.path = file.oldPath;
      } else {
        const m = HUNK_RE.exec(line);
        if (m) {
          hunk = {
            oldStart: Number(m[1]),
            oldLines: m[2] === undefined ? 1 : Number(m[2]),
            newStart: Number(m[3]),
            newLines: m[4] === undefined ? 1 : Number(m[4]),
            header: (m[5] ?? "").trim(),
            lines: [],
          };
          file.hunks.push(hunk);
          oldNo = hunk.oldStart;
          newNo = hunk.newStart;
          oldLeft = hunk.oldLines;
          newLeft = hunk.newLines;
        }
      }
      continue;
    }

    const tag = line[0];
    const body = line.slice(1);
    let dl: DiffLine | undefined;
    if (tag === "+") {
      dl = { kind: "add", newLine: newNo++, text: body };
      newLeft--;
      file.additions++;
    } else if (tag === "-") {
      dl = { kind: "del", oldLine: oldNo++, text: body };
      oldLeft--;
      file.deletions++;
    } else if (tag === " " || line === "") {
      // An empty line inside a hunk is a context line whose trailing space was stripped.
      dl = { kind: "ctx", oldLine: oldNo++, newLine: newNo++, text: body };
      oldLeft--;
      newLeft--;
    }
    // "\ No newline at end of file" carries no line.
    if (dl) hunk!.lines.push(dl);
  }

  for (const f of files) {
    if (f.oldPath === f.path && f.status !== "renamed") delete f.oldPath;
  }
  return files.filter((f) => f.path !== "");
}

/** New-file line numbers that GitHub accepts for a RIGHT-side review comment. */
export function commentableLines(file: DiffFile): Set<number> {
  const out = new Set<number>();
  for (const h of file.hunks) for (const l of h.lines) if (l.newLine !== undefined) out.add(l.newLine);
  return out;
}

export function addedLines(file: DiffFile): Set<number> {
  const out = new Set<number>();
  for (const h of file.hunks) for (const l of h.lines) if (l.kind === "add") out.add(l.newLine!);
  return out;
}

/**
 * Renders a file's hunks for the model. Every new-side line carries its real
 * line number so the model never has to count; removed lines carry none, which
 * also makes it impossible to anchor a comment to them.
 */
export function renderFileDiff(file: DiffFile): string {
  const out: string[] = [];
  for (const h of file.hunks) {
    out.push(`@@ ${h.header || `lines ${h.newStart}-${h.newStart + Math.max(h.newLines - 1, 0)}`} @@`);
    for (const l of h.lines) {
      if (l.kind === "del") out.push(`      - ${l.text}`);
      else out.push(`${String(l.newLine).padStart(5)} ${l.kind === "add" ? "+" : " "} ${l.text}`);
    }
  }
  return out.join("\n");
}

/**
 * Divides a file's diff into pieces of at most `maxTokens` each, so that a large
 * diff is reviewed in full instead of being cut off. Hunks stay whole when they
 * fit; a hunk that is too large is divided between lines. Every line of the
 * diff is in exactly one piece.
 */
export function splitFile(file: DiffFile, maxTokens: number): DiffFile[] {
  const cost = (h: Hunk): number => estimateTokens(renderFileDiff({ ...file, hunks: [h] }));
  const hunks: Hunk[] = [];
  for (const h of file.hunks) {
    if (cost(h) <= maxTokens) {
      hunks.push(h);
      continue;
    }
    let lines: DiffLine[] = [];
    let chars = 0;
    const flush = (): void => {
      if (lines.length === 0) return;
      const first = lines.find((l) => l.newLine !== undefined)?.newLine ?? h.newStart;
      hunks.push({ ...h, newStart: first, newLines: lines.filter((l) => l.newLine !== undefined).length, oldLines: lines.filter((l) => l.kind !== "add").length, lines });
      lines = [];
      chars = 0;
    };
    for (const l of h.lines) {
      // 9 characters of line number and marker are added when the line is rendered.
      if (lines.length > 0 && (chars + l.text.length + 9) / 3.6 > maxTokens - 20) flush();
      lines.push(l);
      chars += l.text.length + 9;
    }
    flush();
  }
  const pieces: DiffFile[] = [];
  let cur: Hunk[] = [];
  let curTokens = 0;
  const close = (): void => {
    if (cur.length === 0) return;
    const all = cur.flatMap((h) => h.lines);
    pieces.push({ ...file, hunks: cur, additions: all.filter((l) => l.kind === "add").length, deletions: all.filter((l) => l.kind === "del").length });
    cur = [];
    curTokens = 0;
  };
  for (const h of hunks) {
    const t = cost(h);
    if (cur.length > 0 && curTokens + t > maxTokens) close();
    cur.push(h);
    curTokens += t;
  }
  close();
  return pieces;
}

/** Rough token estimate. Code averages a little under 4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6);
}
