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

/** Rough token estimate. Code averages a little under 4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6);
}
