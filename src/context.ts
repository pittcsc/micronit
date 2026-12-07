import { estimateTokens } from "./diff.ts";
import type { Repo } from "./git.ts";
import type { DiffFile } from "./types.ts";

/**
 * Codebase context for a diff, built from git alone.
 *
 * One `git grep` pass over the head tree finds every definition line in the
 * languages the PR touches; that index answers "where is this defined?" for any
 * symbol at no further cost. From it the retriever collects, for each changed
 * file:
 *   - the full body of each function a hunk touches (the diff shows 3 lines),
 *   - definitions of symbols the added lines call or construct,
 *   - call sites of functions the PR changes (who breaks if behaviour moved),
 *   - the file's outline, so sibling patterns are visible (e.g. every other
 *     handler calls an auth check).
 * Snippets are ranked and packed into a token budget.
 */

export interface Snippet {
  kind: "enclosing" | "definition" | "caller" | "outline";
  path: string;
  startLine: number;
  endLine: number;
  symbol: string;
  text: string;
  score: number;
}

interface Def {
  name: string;
  path: string;
  line: number;
  text: string;
}

const LANG_GLOBS: Record<string, string[]> = {
  js: ["*.js", "*.jsx", "*.ts", "*.tsx", "*.mjs", "*.cjs", "*.vue", "*.svelte"],
  py: ["*.py"],
  go: ["*.go"],
  rb: ["*.rb", "*.rake"],
  rs: ["*.rs"],
  jvm: ["*.java", "*.kt", "*.scala", "*.groovy"],
  cs: ["*.cs"],
  php: ["*.php"],
  c: ["*.c", "*.h", "*.cc", "*.cpp", "*.hpp"],
  swift: ["*.swift"],
  sql: ["*.sql"],
};

export function langOf(path: string): string | undefined {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  for (const [lang, globs] of Object.entries(LANG_GLOBS)) if (globs.includes(`*.${ext}`)) return lang;
  return undefined;
}

/** Broad ERE prefilter for `git grep`; precise extraction happens in `defName`. */
const DEF_PREFILTER =
  "^[[:space:]]*(export |public |private |protected |internal |static |async |abstract |final |override |pub |pub\\([a-z]+\\) |default |declare |open |suspend |unsafe |extern |virtual |inline )*" +
  "(function|class|interface|type|enum|const|let|var|def|func|fn|struct|trait|impl|module|fun|object|record|namespace|CREATE TABLE|create table)[ *(]";
/** Methods without a keyword: `name(args) {`, `Type name(args) {`, `name = (args) => {`. */
const METHOD_PREFILTER =
  "^[[:space:]]+(public |private |protected |internal |static |async |final |override |readonly |virtual |abstract |synchronized |get |set )*([A-Za-z_][A-Za-z0-9_<>,.?\\[\\]]*[[:space:]]+)?[A-Za-z_$][A-Za-z0-9_$]*[[:space:]]*(=[[:space:]]*(async[[:space:]]*)?)?\\([^;]*\\)[^;]*(\\{|=>)[[:space:]]*$";

const KEYWORDS = new Set(
  "if else for while do switch case return function class const let var new delete typeof instanceof void this super import export from default try catch finally throw async await yield static public private protected def lambda pass raise with as in is not and or None True False self cls func go defer chan map range select struct interface type package fn impl trait pub mut use mod match loop where enum true false null nil undefined end begin rescue ensure unless until elsif then puts require include extend module print println printf len append make string int bool float number object any boolean String Object Array Map Set Promise Error Date Math JSON console log error warn info debug get set has add push pop shift filter reduce forEach keys values entries join split slice trim toString parseInt parseFloat isNaN format open close read write update create remove list dict tuple str repr super isinstance range enumerate zip min max sum abs sorted reversed assert expect describe it test beforeEach afterEach catch then resolve reject constructor render main init run start stop apply call bind exec query find findOne save send json status next fetch".split(
    " ",
  ),
);

/** Name defined on this line, if it is a definition. */
export function defName(line: string): string | undefined {
  const s = line.trim();
  let m =
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(s) ??
    /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+|final\s+|public\s+|private\s+|internal\s+|open\s+|data\s+|sealed\s+|static\s+)*(?:class|interface|enum|trait|struct|module|object|record|namespace)\s+([A-Za-z_][\w]*)/.exec(s) ??
    /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_][\w]*)/.exec(s) ??
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>|<)/.exec(s) ??
    /^(?:async\s+)?def\s+(?:self\.)?([A-Za-z_][\w]*[?!]?)/.exec(s) ??
    /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/.exec(s) ??
    /^(?:pub(?:\([a-z]+\))?\s+)?(?:async\s+|unsafe\s+|const\s+|extern\s+"C"\s+)*fn\s+([A-Za-z_][\w]*)/.exec(s) ??
    /^(?:(?:public|private|protected|internal|override|open|suspend|inline)\s+)*fun\s+(?:<[^>]+>\s*)?(?:[\w.]+\.)?([A-Za-z_][\w]*)/.exec(s) ??
    /^(?:public|private|protected)?\s*(?:static\s+)?function\s+&?([A-Za-z_][\w]*)/.exec(s) ??
    /^create\s+table\s+(?:if\s+not\s+exists\s+)?["`]?(?:\w+\.)?["`]?([A-Za-z_][\w]*)/i.exec(s);
  if (m) return m[1];
  // Keyword-less methods. The name must not be a control keyword (`if (x) {`).
  m = /^(?:(?:public|private|protected|internal|static|async|final|override|readonly|virtual|abstract|synchronized|get|set)\s+)*(?:[A-Za-z_][\w<>,.?[\]]*\s+)?([A-Za-z_$][\w$]*)\s*(?:=\s*(?:async\s*)?)?\([^;]*\)[^;]*(?:\{|=>)\s*$/.exec(s);
  if (m && !KEYWORDS.has(m[1]!) && !/^(?:if|for|while|switch|catch|return|else|with|function)\b/.test(s)) return m[1];
  return undefined;
}

/** Last line (1-based, inclusive) of the block that starts at `start` (1-based). */
export function blockEnd(lines: string[], start: number, maxLines = 80): number {
  const first = lines[start - 1] ?? "";
  const indent = first.length - first.trimStart().length;
  const limit = Math.min(lines.length, start + maxLines - 1);

  // Brace languages: balance from the first `{` found within a few lines.
  let depth = 0;
  let opened = false;
  for (let i = start; i <= Math.min(limit, start + 4) && !opened; i++) {
    if ((lines[i - 1] ?? "").includes("{")) opened = true;
    if (/:\s*(?:#.*)?$/.test(lines[i - 1] ?? "") && !opened) break;
  }
  if (opened) {
    for (let i = start; i <= limit; i++) {
      // Good enough for retrieval: braces in strings rarely unbalance a whole function.
      for (const ch of lines[i - 1] ?? "") {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      if (depth <= 0 && i > start - 1 && (lines.slice(start - 1, i).join("").includes("{"))) return i;
    }
    return limit;
  }

  // Indentation languages (Python, Ruby, YAML-ish): run until a line at or left of the start.
  let end = start;
  for (let i = start + 1; i <= limit; i++) {
    const l = lines[i - 1] ?? "";
    if (!l.trim()) continue;
    const ind = l.length - l.trimStart().length;
    if (ind <= indent) {
      if (/^\s*end\b/.test(l) && ind === indent) end = i;
      break;
    }
    end = i;
  }
  return end;
}

function numbered(lines: string[], start: number, end: number): string {
  const out: string[] = [];
  for (let i = start; i <= end; i++) out.push(`${String(i).padStart(5)}   ${lines[i - 1] ?? ""}`);
  return out.join("\n");
}

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export class ContextRetriever {
  private fileCache = new Map<string, Promise<string[] | undefined>>();
  private defs: Map<string, Def[]> | undefined;

  private repo: Repo;
  private headRef: string;

  constructor(repo: Repo, headRef: string) {
    this.repo = repo;
    this.headRef = headRef;
  }

  private lines(path: string): Promise<string[] | undefined> {
    let p = this.fileCache.get(path);
    if (!p) {
      p = this.repo.show(this.headRef, path).then((t) => t?.split("\n"));
      this.fileCache.set(path, p);
    }
    return p;
  }

  /** Builds the definition index for the languages present in `files`. */
  async index(files: DiffFile[]): Promise<Map<string, Def[]>> {
    if (this.defs) return this.defs;
    const langs = new Set(files.map((f) => langOf(f.path)).filter((l): l is string => !!l));
    const globs = [...langs].flatMap((l) => LANG_GLOBS[l]!);
    if (langs.size > 0) globs.push(...LANG_GLOBS.sql!);
    const defs = new Map<string, Def[]>();
    if (globs.length > 0) {
      const r = await this.repo.run(
        ["grep", "-n", "-I", "-E", "--no-color", "-z", "-e", DEF_PREFILTER, "-e", METHOD_PREFILTER, this.headRef, "--", ...globs.map((g) => `:(glob)**/${g}`)],
        { allowFail: true, maxBuffer: 512 * 1024 * 1024 },
      );
      if (r.code === 0) {
        for (const row of r.stdout.split("\n")) {
          const a = row.indexOf("\0");
          const b = row.indexOf("\0", a + 1);
          if (a < 0 || b < 0) continue;
          const text = row.slice(b + 1);
          if (text.length > 400) continue;
          const name = defName(text);
          if (!name || name.length < 2) continue;
          const path = row.slice(this.headRef.length + 1, a);
          if (/(?:^|\/)(?:node_modules|vendor|dist|build|third_party)\/|\.min\./.test(path)) continue;
          const list = defs.get(name);
          const def = { name, path, line: Number(row.slice(a + 1, b)), text };
          if (list) list.push(def);
          else defs.set(name, [def]);
        }
      }
    }
    this.defs = defs;
    return defs;
  }

  /** Context snippets for one changed file, best first, within `maxTokens`. */
  async forFile(file: DiffFile, allFiles: DiffFile[], maxTokens: number): Promise<Snippet[]> {
    if (file.binary || file.status === "deleted" || maxTokens <= 0) return [];
    const defs = await this.index(allFiles);
    const lines = await this.lines(file.path);
    if (!lines) return [];
    const snippets: Snippet[] = [];

    const shown = new Set<number>();
    const added: { line: number; text: string }[] = [];
    for (const h of file.hunks)
      for (const l of h.lines) {
        if (l.newLine !== undefined) shown.add(l.newLine);
        if (l.kind === "add") added.push({ line: l.newLine!, text: l.text });
      }
    if (added.length === 0 && file.deletions === 0) return [];

    // Definitions in this file, with their extents.
    const local: { name: string; start: number; end: number }[] = [];
    for (let i = 1; i <= lines.length; i++) {
      const text = lines[i - 1]!;
      if (text.length > 400) continue;
      const name = defName(text);
      if (name && !KEYWORDS.has(name)) local.push({ name, start: i, end: blockEnd(lines, i) });
    }

    // 1. Enclosing functions the diff only partly shows.
    const changedDefs = new Map<string, { name: string; start: number; end: number }>();
    const touched = new Set<number>(added.map((a) => a.line));
    for (const h of file.hunks) {
      // A hunk with only deletions still changes the function around it.
      if (!h.lines.some((l) => l.kind === "add") && h.lines.some((l) => l.kind === "del")) touched.add(h.newStart);
    }
    for (const line of touched) {
      // Innermost definition containing the line.
      let best: (typeof local)[number] | undefined;
      for (const d of local) if (d.start <= line && line <= d.end && (!best || d.start >= best.start)) best = d;
      if (best) changedDefs.set(`${best.name}:${best.start}`, best);
    }
    for (const d of changedDefs.values()) {
      let hidden = 0;
      for (let i = d.start; i <= d.end; i++) if (!shown.has(i)) hidden++;
      if (hidden < 3 || file.status === "added") continue;
      snippets.push({
        kind: "enclosing",
        path: file.path,
        startLine: d.start,
        endLine: d.end,
        symbol: d.name,
        text: numbered(lines, d.start, d.end),
        score: 100 - Math.min(40, (d.end - d.start) / 4),
      });
    }

    // 2. Definitions of symbols that added lines use.
    const wanted = new Map<string, number>();
    for (const { text } of added) {
      if (text.length > 400 || /^\s*(?:\/\/|#|\*|\/\*)/.test(text)) continue;
      for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]{2,})\s*(\(|<[\w, ]+>\(|\{)?/g)) {
        const name = m[1]!;
        if (KEYWORDS.has(name)) continue;
        const isCall = m[2] === "(" || (m[2]?.startsWith("<") ?? false);
        const isType = /^[A-Z][a-z0-9]+[A-Z]|^[A-Z][a-z0-9]{2,}/.test(name);
        if (!isCall && !isType) continue;
        wanted.set(name, (wanted.get(name) ?? 0) + (isCall ? 2 : 1));
      }
    }
    // `users.get(...)`: a common method name is only worth resolving when its
    // qualifier names the file that defines it.
    const qualified = new Map<string, string>();
    for (const { text } of added) {
      if (text.length > 400) continue;
      for (const m of text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g)) qualified.set(m[2]!, m[1]!.toLowerCase());
    }
    const importsText = lines.slice(0, 80).join("\n");
    const dir = file.path.slice(0, file.path.lastIndexOf("/") + 1);
    const changedPaths = new Set(allFiles.map((f) => f.path));
    const defTasks: { def: Def; score: number }[] = [];
    for (const [name, qualifier] of qualified) {
      if (wanted.has(name)) continue;
      const def = defs.get(name)?.find((d) => {
        const base = d.path.slice(d.path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "").toLowerCase();
        return base === qualifier || base === `${qualifier}s` || `${base}s` === qualifier;
      });
      if (def && !(def.path === file.path && shown.has(def.line))) defTasks.push({ def, score: 80 });
    }
    for (const [name, weight] of wanted) {
      const cands = defs.get(name);
      if (!cands) continue;
      const scored = cands
        .map((def) => {
          let s = 0;
          if (def.path === file.path) s += 6;
          else if (dir && def.path.startsWith(dir)) s += 3;
          const base = def.path.slice(def.path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
          if (base.length > 2 && importsText.includes(base)) s += 4;
          if (changedPaths.has(def.path)) s += 1;
          if (/(?:^|\/)(?:tests?|__tests__|spec|mocks?|fixtures?)\/|[._-](?:test|spec)\./.test(def.path)) s -= 4;
          return { def, s };
        })
        .sort((a, b) => b.s - a.s);
      const top = scored[0]!;
      // Many same-named definitions and no signal to pick one: showing a guess would mislead.
      if (cands.length > 3 && top.s < 3) continue;
      if (top.def.path === file.path && shown.has(top.def.line)) continue;
      defTasks.push({ def: top.def, score: 60 + top.s * 3 + Math.min(weight, 6) - Math.min(cands.length, 10) });
    }
    defTasks.sort((a, b) => b.score - a.score);
    const defSnips = await pool(defTasks.slice(0, 14), 6, async ({ def, score }) => {
      const dl = def.path === file.path ? lines : await this.lines(def.path);
      if (!dl) return undefined;
      const end = Math.min(blockEnd(dl, def.line, 45), def.line + 44);
      const snip: Snippet = { kind: "definition", path: def.path, startLine: def.line, endLine: end, symbol: def.name, text: numbered(dl, def.line, end), score };
      return snip;
    });
    for (const s of defSnips) if (s) snippets.push(s);

    // 3. Call sites of functions this PR changes (outside the hunks themselves).
    const callerTargets = [...changedDefs.values()]
      .filter((d) => d.name.length >= 4 && (defs.get(d.name)?.length ?? 1) <= 3)
      .slice(0, 5);
    const hunkLines = new Map<string, Set<number>>();
    for (const f of allFiles) {
      const set = new Set<number>();
      for (const h of f.hunks) for (const l of h.lines) if (l.newLine !== undefined) set.add(l.newLine);
      hunkLines.set(f.path, set);
    }
    const callerSnips = await pool(callerTargets, 4, async (d) => {
      const hits = await this.repo.grep(this.headRef, d.name, [], 60);
      // A name used everywhere is not a specific enough signal.
      if (hits.length >= 60) return [];
      const sites = hits
        .filter((h) => !(h.path === file.path && h.line >= d.start && h.line <= d.end))
        .filter((h) => !hunkLines.get(h.path)?.has(h.line))
        .filter((h) => new RegExp(`(?<![\\w$])${d.name.replace(/[$]/g, "\\$")}\\s*\\(`).test(h.text) && defName(h.text) !== d.name)
        .sort((a, b) => Number(/test|spec/i.test(a.path)) - Number(/test|spec/i.test(b.path)));
      const out: Snippet[] = [];
      const perFile = new Set<string>();
      for (const h of sites) {
        if (perFile.has(h.path) || out.length >= 3) continue;
        perFile.add(h.path);
        const fl = h.path === file.path ? lines : await this.lines(h.path);
        if (!fl) continue;
        const start = Math.max(1, h.line - 4);
        const end = Math.min(fl.length, h.line + 4);
        out.push({ kind: "caller", path: h.path, startLine: start, endLine: end, symbol: d.name, text: numbered(fl, start, end), score: 55 - out.length * 5 - (/test|spec/i.test(h.path) ? 15 : 0) });
      }
      return out;
    });
    snippets.push(...callerSnips.flat());

    // 4. Outline: sibling definitions, so patterns the new code should follow are visible.
    if (local.length >= 3 && file.status !== "added") {
      const outline = local.slice(0, 60).map((d) => `${String(d.start).padStart(5)}   ${(lines[d.start - 1] ?? "").trim().slice(0, 140)}`);
      snippets.push({ kind: "outline", path: file.path, startLine: 1, endLine: lines.length, symbol: "", text: outline.join("\n"), score: 30 });
    }

    // Pack best-first; skip snippets that overlap one already taken.
    snippets.sort((a, b) => b.score - a.score);
    const taken: Snippet[] = [];
    let used = 0;
    for (const s of snippets) {
      const cost = estimateTokens(s.text) + 20;
      if (used + cost > maxTokens) continue;
      if (s.kind !== "outline" && taken.some((t) => t.kind !== "outline" && t.path === s.path && t.startLine <= s.endLine && s.startLine <= t.endLine)) continue;
      taken.push(s);
      used += cost;
    }
    return taken;
  }

  /** A window of a file at head, for the verifier. */
  async window(path: string, line: number, before: number, after: number): Promise<{ text: string; start: number; end: number } | undefined> {
    const lines = await this.lines(path);
    if (!lines) return undefined;
    const start = Math.max(1, line - before);
    const end = Math.min(lines.length, line + after);
    return { text: numbered(lines, start, end), start, end };
  }

  /**
   * Verifier tool: the definition of an identifier plus where it is used.
   * The query is matched as a fixed whole word, so it cannot act as a pattern.
   */
  async search(query: string, allFiles: DiffFile[], maxTokens: number): Promise<string> {
    const name = query.trim().split(/[.\s(]/).filter(Boolean).pop() ?? "";
    if (!/^[A-Za-z_$][\w$]{1,79}$/.test(name)) return `search "${query.slice(0, 40)}": not an identifier`;
    const defs = (await this.index(allFiles)).get(name) ?? [];
    const out: string[] = [];
    let used = 0;
    for (const def of defs.slice(0, 3)) {
      const dl = await this.lines(def.path);
      if (!dl) continue;
      const end = Math.min(blockEnd(dl, def.line, 60), def.line + 59);
      const text = `--- ${def.path}:${def.line}-${end} (definition of ${name})\n${numbered(dl, def.line, end)}`;
      if (used + estimateTokens(text) > maxTokens * 0.75) break;
      used += estimateTokens(text);
      out.push(text);
    }
    const hits = (await this.repo.grep(this.headRef, name, [], 40)).filter((h) => !defs.some((d) => d.path === h.path && d.line === h.line));
    if (hits.length) {
      const uses = hits.slice(0, 15).map((h) => `${h.path}:${h.line}: ${h.text.trim().slice(0, 160)}`);
      const text = `--- uses of ${name}${hits.length >= 40 ? " (first of many)" : ""}\n${uses.join("\n")}`;
      if (used + estimateTokens(text) <= maxTokens) out.push(text);
    }
    return out.length ? out.join("\n\n") : `search "${name}": no definition or use found`;
  }

  /** Verifier tool: a file region. Paths are read from the commit's tree, so "../" cannot leave it. */
  async read(path: string, line: number, maxTokens: number): Promise<string> {
    const clean = path.trim().replace(/^\.?\//, "");
    const lines = await this.lines(clean);
    if (!lines) return `read "${clean.slice(0, 120)}": no such file`;
    const at = Number.isInteger(line) && line > 0 ? Math.min(line, lines.length) : 1;
    let before = 40;
    let after = 40;
    let start = Math.max(1, at - before);
    let end = Math.min(lines.length, at + after);
    let text = numbered(lines, start, end);
    while (estimateTokens(text) > maxTokens && after > 5) {
      before = Math.floor(before / 2);
      after = Math.floor(after / 2);
      start = Math.max(1, at - before);
      end = Math.min(lines.length, at + after);
      text = numbered(lines, start, end);
    }
    return `--- ${clean}:${start}-${end}\n${text}`;
  }

  /** Definitions for symbols named in free text (a finding), for the verifier. */
  async lookup(names: string[], nearPath: string, maxTokens: number, allFiles: DiffFile[]): Promise<Snippet[]> {
    const defs = await this.index(allFiles);
    const dir = nearPath.slice(0, nearPath.lastIndexOf("/") + 1);
    const out: Snippet[] = [];
    let used = 0;
    for (const name of new Set(names)) {
      const cands = defs.get(name);
      if (!cands || cands.length > 6) continue;
      const def = cands.find((d) => d.path === nearPath) ?? cands.find((d) => dir && d.path.startsWith(dir)) ?? (cands.length <= 2 ? cands[0] : undefined);
      if (!def) continue;
      const dl = await this.lines(def.path);
      if (!dl) continue;
      const end = Math.min(blockEnd(dl, def.line, 60), def.line + 59);
      const text = numbered(dl, def.line, end);
      const cost = estimateTokens(text) + 20;
      if (used + cost > maxTokens) continue;
      used += cost;
      out.push({ kind: "definition", path: def.path, startLine: def.line, endLine: end, symbol: name, text, score: 0 });
    }
    return out;
  }
}

export function renderSnippets(snippets: Snippet[]): string {
  const label: Record<Snippet["kind"], string> = {
    enclosing: "full body of a function this change touches",
    definition: "definition of a symbol the change uses",
    caller: "existing call site of a function this change modifies",
    outline: "outline of the changed file (definition lines only)",
  };
  return snippets
    .map((s) => `--- ${s.path}${s.kind === "outline" ? "" : `:${s.startLine}-${s.endLine}`} (${label[s.kind]}${s.symbol ? `: ${s.symbol}` : ""})\n${s.text}`)
    .join("\n\n");
}
