import { execFile } from "node:child_process";

export interface GitResult {
  stdout: string;
  code: number;
}

/**
 * Read-only view of a repository. Every command goes through execFile with an
 * argument array, so untrusted names (paths, refs, symbols) are never parsed by
 * a shell. Nothing here checks out, builds, or runs repository content.
 */
export class Repo {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  run(args: string[], opts: { maxBuffer?: number; allowFail?: boolean } = {}): Promise<GitResult> {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        // Hooks, pagers, external diff drivers and textconv filters come from repo or
        // user config; disabling them keeps "git as a reader" from running anything.
        ["-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "core.fsmonitor=false", ...args],
        {
          cwd: this.dir,
          maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
        },
        (err, stdout) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          if (err && !opts.allowFail) reject(new Error(`git ${args[0]} failed (${code}): ${err.message.slice(0, 500)}`));
          else resolve({ stdout, code });
        },
      );
    });
  }

  /** Diff between two commits. Pass the merge base as `from` to get the PR's own changes. */
  async diff(from: string, to: string, contextLines = 3): Promise<string> {
    const { stdout } = await this.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", `-U${contextLines}`, from, to]);
    return stdout;
  }

  async changedPaths(from: string, to: string): Promise<string[]> {
    const r = await this.run(["diff", "--no-ext-diff", "--name-only", "--no-renames", "-z", from, to], { allowFail: true });
    return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : [];
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.run(["merge-base", a, b])).stdout.trim();
  }

  async resolve(ref: string): Promise<string | undefined> {
    const r = await this.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFail: true });
    return r.code === 0 ? r.stdout.trim() : undefined;
  }

  /** File content at a ref, or undefined if it does not exist there or is too large. */
  async show(ref: string, path: string, maxBytes = 400_000): Promise<string | undefined> {
    const r = await this.run(["show", `${ref}:${path}`], { allowFail: true, maxBuffer: maxBytes });
    if (r.code !== 0) return undefined;
    // A NUL byte means binary; nothing downstream can use it.
    return r.stdout.includes("\0") ? undefined : r.stdout;
  }

  async listFiles(ref: string): Promise<string[]> {
    const { stdout } = await this.run(["ls-tree", "-r", "--name-only", "-z", ref]);
    return stdout.split("\0").filter(Boolean);
  }

  /**
   * Fixed-string, whole-word search at a ref. `pathspecs` limits the search.
   * Returns at most `limit` matches.
   */
  async grep(
    ref: string,
    word: string,
    pathspecs: string[] = [],
    limit = 200,
  ): Promise<{ path: string; line: number; text: string }[]> {
    const r = await this.run(
      ["grep", "-n", "-I", "-w", "-F", "--no-color", "-z", "-e", word, ref, "--", ...pathspecs],
      { allowFail: true },
    );
    if (r.code !== 0) return [];
    const out: { path: string; line: number; text: string }[] = [];
    for (const row of r.stdout.split("\n")) {
      // With -z the row is "<ref>:<path>\0<line>\0<text>".
      const parts = row.split("\0");
      if (parts.length < 3) continue;
      const path = parts[0]!.slice(ref.length + 1);
      out.push({ path, line: Number(parts[1]), text: parts.slice(2).join("\0").slice(0, 300) });
      if (out.length >= limit) break;
    }
    return out;
  }
}
